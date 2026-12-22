// @ts-check
/* global randomId -- from gemini-live-api.js (see index.html) */
/* exported LiveAudioOutputManager, LiveAudioInputManager, MicLevelMeter, LiveVideoManager,
   LiveScreenManager, LiveVideoOutputManager, G3RtcWebRtcManager, parseIntervalMs,
   stopStreamTracks, runAudioOutputMethod, AUDIO_INTERVAL_MS, VIDEO_INTERVAL_MS */

// A playback worklet crash this long after the player started is treated as a
// new problem: the wait before rebuilding starts over at 1 s.
const PLAYER_CRASH_RESET_MS = 60000;

const arrayBufferByteLengthGetter =
    Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get ?? null;
const sharedArrayBufferByteLengthGetter =
    typeof SharedArrayBuffer === "function"
        ? (Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")?.get ?? null)
        : null;

/**
 * Returns the byteLength of an ArrayBuffer or SharedArrayBuffer (including
 * cross-realm buffers) without invoking user getters or Symbol.toStringTag,
 * or `null` for non-buffer values.
 * @param {unknown} value
 * @returns {number | null}
 */
function readArrayBufferByteLength(value) {
    if (!value || typeof value !== "object") return null;
    if (arrayBufferByteLengthGetter) {
        try {
            return arrayBufferByteLengthGetter.call(value);
        } catch {
            // Not an ArrayBuffer.
        }
    }
    if (sharedArrayBufferByteLengthGetter) {
        try {
            return sharedArrayBufferByteLengthGetter.call(value);
        } catch {
            // Not a SharedArrayBuffer.
        }
    }
    return null;
}

/**
 * Safely resolves a base64 codec (`atob` or `btoa`), preferring `window` when
 * available and falling back to `globalThis` if `window` is absent, lacks the
 * function, or throws from a host getter.
 * @param {"atob" | "btoa"} name
 * @returns {{ fn: (input: string) => string, receiver: unknown } | null}
 */
function resolveBase64Codec(name) {
    try {
        const win = window;
        if (win) {
            const fn = win[name];
            if (typeof fn === "function") {
                return { fn, receiver: win };
            }
        }
    } catch {
        // Fall through to globalThis lookup.
    }
    try {
        const fn = globalThis[name];
        if (typeof fn === "function") {
            return { fn, receiver: globalThis };
        }
    } catch {
        // Fall through to null.
    }
    return null;
}

/**
 * Decodes a base64 string into an ArrayBuffer, preferring `window.atob` when
 * available and falling back to `globalThis.atob` in non-`window` realms.
 * @param {string} base64
 * @returns {ArrayBuffer}
 */
function decodeBase64ToArrayBuffer(base64) {
    if (typeof base64 !== "string") {
        throw new TypeError("Base64 data must be a string");
    }
    const codec = resolveBase64Codec("atob");
    if (!codec) {
        throw new TypeError("Base64 decoding (atob) is unavailable");
    }
    const binaryString = codec.fn.call(codec.receiver, base64);
    if (typeof binaryString !== "string") {
        throw new TypeError("Base64 decoding (atob) is unavailable");
    }
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
}

/**
 * Encodes a binary string to base64, preferring `window.btoa` when available
 * and falling back to `globalThis.btoa` in non-`window` realms.
 * @param {string} binaryString
 * @returns {string}
 */
function encodeBinaryStringToBase64(binaryString) {
    if (typeof binaryString !== "string") {
        throw new TypeError("Binary data must be a string");
    }
    const codec = resolveBase64Codec("btoa");
    if (!codec) {
        throw new TypeError("Base64 encoding (btoa) is unavailable");
    }
    const encoded = codec.fn.call(codec.receiver, binaryString);
    if (typeof encoded !== "string") {
        throw new TypeError("Base64 encoding (btoa) is unavailable");
    }
    return encoded;
}

/**
 * Resolves the browser's AudioContext constructor across global and
 * WebKit-prefixed realms.
 * @returns {typeof AudioContext | null}
 */
function getAudioContextConstructor() {
    try {
        const ctor = globalThis.AudioContext;
        if (typeof ctor === "function") return ctor;
    } catch {
        // Fall through to window-scoped lookup.
    }
    /** @type {(Window & typeof globalThis) | null} */
    let win = null;
    try {
        const candidate = globalThis.window;
        if (candidate) win = candidate;
    } catch {
        // Ignore throwing window getter.
    }
    if (win) {
        if (win !== /** @type {unknown} */ (globalThis)) {
            try {
                const ctor = win.AudioContext;
                if (typeof ctor === "function") return ctor;
            } catch {
                // Fall through to WebKit-prefixed lookup.
            }
        }
        try {
            const webkitCtor = win.webkitAudioContext;
            if (typeof webkitCtor === "function") return webkitCtor;
        } catch {
            // Fall through to null.
        }
    }
    return null;
}

/**
 * Resolves the browser's AudioWorkletNode constructor across global and
 * `window` realms.
 * @returns {typeof AudioWorkletNode | null}
 */
function getAudioWorkletNodeConstructor() {
    try {
        const ctor = globalThis.AudioWorkletNode;
        if (typeof ctor === "function") return ctor;
    } catch {
        // Fall through to window-scoped lookup.
    }
    /** @type {(Window & typeof globalThis) | null} */
    let win = null;
    try {
        const candidate = globalThis.window;
        if (candidate) win = candidate;
    } catch {
        // Ignore throwing window getter.
    }
    if (win && win !== /** @type {unknown} */ (globalThis)) {
        try {
            const ctor = win.AudioWorkletNode;
            if (typeof ctor === "function") return ctor;
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Safely reads `pc.connectionState`, returning `null` if the peer connection
 * is missing or its `connectionState` getter throws.
 * @param {RTCPeerConnection | null | undefined} pc
 * @returns {RTCPeerConnectionState | null}
 */
function readPeerConnectionState(pc) {
    if (!pc) return null;
    try {
        return pc.connectionState ?? null;
    } catch {
        return null;
    }
}

/**
 * Safely reads `audioContext.state`, returning `null` if the context is missing
 * or its `state` getter throws.
 * @param {AudioContext | null | undefined} audioContext
 * @returns {AudioContextState | null}
 */
function readAudioContextState(audioContext) {
    if (!audioContext) return null;
    try {
        return audioContext.state;
    } catch {
        return null;
    }
}

/**
 * Evaluates an optional ownership predicate for error logging. Returns `true`
 * when no predicate is provided or when it throws, so best-effort teardown
 * helpers never let a predicate error escape.
 * @param {(() => boolean) | null | undefined} isStillOwned
 * @returns {boolean}
 */
function isOwnedForLog(isStillOwned) {
    if (typeof isStillOwned !== "function") return true;
    try {
        return Boolean(isStillOwned());
    } catch {
        return true;
    }
}

/**
 * Suppresses an unhandled rejection on a native Promise without reading its
 * `.then` or `.catch` property (which may throw or trigger side effects on a
 * hostile or superseded thenable), retrying once on catch when a one-shot
 * throwing `.constructor` getter succeeds on read #2 (and likewise for any
 * chained species Promise). When `onAfterThen` is provided, invokes it after
 * each `Promise.prototype.then` call so callers can observe state changes
 * caused by `.constructor` / `[Symbol.species]` before any subsequent
 * suppression call can bounce state back. Returns true when handled as a native
 * Promise.
 * @param {unknown} value
 * @param {(() => unknown) | null} [onAfterThen=null]
 * @returns {boolean}
 */
function suppressNativePromiseRejection(value, onAfterThen = null) {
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
 * before suppressing any rejected chained Promise (unless
 * `options.suppressChained` is `false`) and retrying once on catch when a
 * one-shot throwing `.constructor` getter succeeds on read #2. Returns `true`
 * when the handlers were attached.
 * @template T
 * @param {unknown} target
 * @param {(value: T) => unknown} onFulfilled
 * @param {(error: unknown) => unknown} onRejected
 * @param {{
 *   onChained?: (chained: unknown) => void,
 *   onError?: (error: unknown) => void,
 *   shouldRetry?: () => boolean,
 *   onAfterAttach?: () => unknown,
 *   suppressChained?: boolean,
 * } | null} [options=null]
 * @returns {boolean}
 */
function attachMediaNativePromiseHandlers(target, onFulfilled, onRejected, options = null) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
    const opts = options && (typeof options === "object" || typeof options === "function") ? options : null;
    const suppressChained = !opts || opts.suppressChained !== false;
    const shouldRetry = opts && typeof opts.shouldRetry === "function" ? opts.shouldRetry : null;
    const onAfterAttach = opts && typeof opts.onAfterAttach === "function" ? opts.onAfterAttach : null;
    const onChained = opts && typeof opts.onChained === "function" ? opts.onChained : null;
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
        if (suppressChained && chained !== target) {
            suppressNativePromiseRejection(chained, onAfterAttach);
        }
        if (onChained) {
            onChained(chained);
        }
        return true;
    }
    return false;
}

/**
 * Best-effort suppression of rejections on either a native Promise (without
 * reading hostile `.then`/`.catch` getters) or a custom thenable. When
 * `isStillOwned` is provided, skips reading or invoking `.catch`/`.then` on a
 * non-native thenable once superseded.
 * @param {unknown} value
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function suppressPromiseRejection(value, isStillOwned = null) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) return;
    let superseded = false;
    const stillOwned = () => {
        if (superseded) return false;
        if (typeof isStillOwned !== "function") return true;
        try {
            if (!isStillOwned()) {
                superseded = true;
                return false;
            }
            return true;
        } catch {
            superseded = true;
            return false;
        }
    };
    stillOwned();
    if (suppressNativePromiseRejection(value, stillOwned)) return;
    try {
        if (!stillOwned()) return;
        const catchFn = /** @type {{ catch?: unknown }} */ (value).catch;
        if (!stillOwned()) return;
        if (typeof catchFn === "function") {
            const chained = catchFn.call(value, () => {});
            stillOwned();
            if (chained !== value) {
                suppressNativePromiseRejection(chained, stillOwned);
            }
            return;
        }
        const thenFn = /** @type {{ then?: unknown }} */ (value).then;
        if (!stillOwned()) return;
        if (typeof thenFn === "function") {
            const chained = thenFn.call(
                value,
                () => {},
                () => {}
            );
            stillOwned();
            if (chained !== value) {
                suppressNativePromiseRejection(chained, stillOwned);
            }
        }
    } catch {
        // Best effort; ignore throwing thenables.
    }
}

/**
 * Checks whether an object currently defines an own data property `fieldName`
 * without invoking any getter.
 * @param {unknown} target
 * @param {string} fieldName
 * @returns {boolean}
 */
function hasOwnDataProperty(target, fieldName) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
    try {
        const desc = Object.getOwnPropertyDescriptor(target, fieldName);
        return Boolean(desc && "value" in desc);
    } catch {
        return false;
    }
}

/**
 * Compares two values using SameValueZero semantics (`NaN` equals `NaN`, `-0`
 * equals `+0`) so a pre-existing `NaN` generation snapshot does not falsely
 * self-supersede while any change away from it is still detected.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function isSameMediaGeneration(a, b) {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/**
 * Checks without invoking any property getter whether `target[fieldName]`
 * changed away from `expectedValue`. When `hadOwnData` is true, also detects
 * deleting the own property; own setter-only redefinitions are always detected
 * when `expectedValue !== undefined`.
 * @param {unknown} target
 * @param {string} fieldName
 * @param {unknown} expectedValue
 * @param {boolean} hadOwnData
 * @param {boolean} [onError]
 * @returns {boolean}
 */
function isOwnDataFieldChanged(target, fieldName, expectedValue, hadOwnData, onError = false) {
    try {
        const desc = Object.getOwnPropertyDescriptor(target, fieldName);
        if (desc) {
            if ("value" in desc) {
                return !isSameMediaGeneration(desc.value, expectedValue);
            }
            if (typeof desc.get !== "function") {
                return expectedValue !== undefined;
            }
            return false;
        }
        return hadOwnData && expectedValue !== undefined;
    } catch {
        // Ignore descriptor lookup errors unless the caller treats them as changed.
        return onError;
    }
}

/**
 * Snapshots an own data property `target[fieldName]` without invoking any
 * getter and returns a predicate reporting whether that own data property later
 * changed, was deleted, or was redefined as a setter-only accessor. Returns a
 * predicate that always yields `false` when `target[fieldName]` is not an own
 * data property at snapshot time.
 * @param {unknown} target
 * @param {string} fieldName
 * @returns {() => boolean}
 */
function createOwnDataChangeChecker(target, fieldName) {
    /** @type {PropertyDescriptor | null} */
    let initialDesc = null;
    try {
        initialDesc = Object.getOwnPropertyDescriptor(target, fieldName) || null;
    } catch {
        // Ignore descriptor lookup errors.
    }
    const hadOwnData = Boolean(initialDesc && "value" in initialDesc);
    const initialValue = hadOwnData && initialDesc ? initialDesc.value : undefined;
    let changed = false;
    return () => {
        if (changed) return true;
        if (hadOwnData && isOwnDataFieldChanged(target, fieldName, initialValue, true)) {
            changed = true;
            return true;
        }
        return false;
    };
}

/**
 * Wraps a return value into a clean Promise without letting a hostile `.then`
 * getter on a native Promise leave its rejection unhandled or throw on later
 * `.then()`/`.catch()` chaining. When `isOwned` is provided, skips invoking
 * `.then` on superseded non-native thenables. When `options.ignoreValue` is
 * true, resolves native Promises and non-native results to `undefined` so a
 * fulfilled post-resolution revoked Proxy or one-shot `.then` object cannot
 * fail resolution.
 * @param {unknown} value
 * @param {(() => boolean) | null} [isOwned]
 * @param {{ignoreValue?: boolean} | null} [options]
 * @returns {Promise<unknown>}
 */
function toSafePromise(value, isOwned, options) {
    const checkOwned = typeof isOwned === "function" ? isOwned : null;
    let ignoreValue = false;
    try {
        ignoreValue = Boolean(options && options.ignoreValue);
    } catch (error) {
        suppressNativePromiseRejection(value);
        return Promise.reject(error);
    }
    if (value && (typeof value === "object" || typeof value === "function")) {
        if (checkOwned) {
            let owned;
            try {
                owned = checkOwned();
            } catch (error) {
                suppressNativePromiseRejection(value);
                return Promise.reject(error);
            }
            if (!owned) {
                suppressNativePromiseRejection(value);
                return Promise.resolve(undefined);
            }
        }
        let ownershipFailed = false;
        /** @type {unknown} */
        let ownershipError;
        let supersededDuringAttach = false;
        let ignoreLateSettlement = false;
        const checkRetryOwned = checkOwned
            ? () => {
                  if (ownershipFailed || supersededDuringAttach) return false;
                  try {
                      const stillOwned = Boolean(checkOwned());
                      if (!stillOwned) {
                          supersededDuringAttach = true;
                      }
                      return stillOwned;
                  } catch (error) {
                      ownershipFailed = true;
                      ownershipError = error;
                      return false;
                  }
              }
            : null;
        let isNative = false;
        const wrapped = new Promise((resolve, reject) => {
            isNative = attachMediaNativePromiseHandlers(
                value,
                (resolved) => {
                    if (ignoreLateSettlement) return;
                    resolve(ignoreValue ? undefined : resolved);
                },
                (err) => {
                    if (ignoreLateSettlement) return;
                    reject(err);
                },
                checkRetryOwned ? { shouldRetry: checkRetryOwned, onAfterAttach: checkRetryOwned } : null
            );
        });
        if (isNative) {
            if (ownershipFailed) {
                ignoreLateSettlement = true;
                return Promise.reject(ownershipError);
            }
            if (supersededDuringAttach) {
                ignoreLateSettlement = true;
                return Promise.resolve(undefined);
            }
            return wrapped;
        }
        if (ownershipFailed) {
            suppressNativePromiseRejection(value);
            return Promise.reject(ownershipError);
        }
        if (supersededDuringAttach) {
            suppressNativePromiseRejection(value);
            return Promise.resolve(undefined);
        }
        return awaitOwnedMediaValue(value, checkOwned || (() => true), { fallbackNativePromise: true }).then(
            (wrappedResult) => (ignoreValue ? undefined : wrappedResult.value)
        );
    }
    return Promise.resolve(ignoreValue ? undefined : value);
}

/**
 * Returns `true` when `proto` looks like a native `Promise.prototype` (own
 * `[Symbol.toStringTag] === "Promise"` data property whose prototype is an
 * `Object.prototype` with `null` prototype).
 * @param {object} proto
 * @returns {boolean}
 */
function isNativeMediaPromisePrototype(proto) {
    const tagDesc = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag);
    if (!tagDesc || !("value" in tagDesc) || tagDesc.value !== "Promise") {
        return false;
    }
    const baseProto = Object.getPrototypeOf(proto);
    return Boolean(baseProto && Object.getPrototypeOf(baseProto) === null);
}

/**
 * Returns `true` when `then` is the native `Promise.prototype.then` from a
 * `Promise.prototype` on `target`'s prototype chain without invoking getters.
 * @param {unknown} target
 * @param {unknown} then
 * @returns {boolean}
 */
function isCrossRealmNativeMediaPromiseThen(target, then) {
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
                return isNativeMediaPromisePrototype(proto);
            }
            proto = Object.getPrototypeOf(proto);
        }
    } catch {
        // Ignore hostile prototypes or revoked Proxies.
    }
    return false;
}

/**
 * Returns `true` when `catchFn` is native `Promise.prototype.catch` (same-realm
 * or cross-realm on `target`'s prototype chain) and `target`'s nearest `.then`
 * descriptor is an unmodified native `Promise.prototype.then` without invoking
 * any getters (so shadowed `target.then` spies or getters still run through
 * `catchFn`).
 * @param {unknown} target
 * @param {unknown} catchFn
 * @returns {boolean}
 */
function hasUnmodifiedNativeMediaPromiseCatch(target, catchFn) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
    if (typeof catchFn !== "function") return false;
    try {
        let isNativeCatch = catchFn === Promise.prototype.catch;
        if (!isNativeCatch) {
            if (
                !/^function\s+catch\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/.test(
                    Function.prototype.toString.call(catchFn)
                )
            ) {
                return false;
            }
            let proto = Object.getPrototypeOf(target);
            for (let depth = 0; proto && depth < 16; depth += 1) {
                const desc = Object.getOwnPropertyDescriptor(proto, "catch");
                if (desc) {
                    if (!("value" in desc) || desc.value !== catchFn) {
                        return false;
                    }
                    isNativeCatch = isNativeMediaPromisePrototype(proto);
                    break;
                }
                proto = Object.getPrototypeOf(proto);
            }
        }
        if (!isNativeCatch) return false;

        let obj = /** @type {object | null} */ (target);
        for (let depth = 0; obj && depth < 16; depth += 1) {
            const desc = Object.getOwnPropertyDescriptor(obj, "then");
            if (desc) {
                if (!("value" in desc) || typeof desc.value !== "function") {
                    return false;
                }
                if (desc.value === Promise.prototype.then) {
                    return true;
                }
                if (depth === 0) {
                    return false;
                }
                if (
                    !/^function\s+then\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/.test(
                        Function.prototype.toString.call(desc.value)
                    )
                ) {
                    return false;
                }
                return isNativeMediaPromisePrototype(obj);
            }
            obj = Object.getPrototypeOf(obj);
        }
    } catch {
        // Ignore hostile prototypes or revoked Proxies.
    }
    return false;
}

/**
 * Returns `true` when `target` may have a callable `.then` property (an own or
 * inherited function value or getter, a deep prototype chain, or a hostile/
 * revoked Proxy) without invoking any `.then` getter. Returns `false` when
 * `target` has no `.then` descriptor on its prototype chain or its nearest
 * `.then` descriptor is a non-function data property or setter-only accessor.
 * @param {unknown} target
 * @returns {boolean}
 */
function hasPossibleMediaThenProperty(target) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) {
        return false;
    }
    try {
        let obj = /** @type {object | null} */ (target);
        for (let depth = 0; obj && depth < 16; depth += 1) {
            const desc = Object.getOwnPropertyDescriptor(obj, "then");
            if (desc) {
                return "value" in desc ? typeof desc.value === "function" : typeof desc.get === "function";
            }
            obj = Object.getPrototypeOf(obj);
        }
        return obj !== null;
    } catch {
        // Hostile Proxy or revoked Proxy: conservatively treat as possible thenable.
        return true;
    }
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
 * `Promise.prototype.then` (without reading `.then`) so synchronous failure
 * rejections are preserved while custom thenables skip `.then`.
 * When `options.onSupersededValue` is provided and an abandoned or superseded
 * value is a native Promise, attaches a `Promise.prototype.then` handler
 * (without reading `.then`) so any late-resolved resource (e.g. `MediaStream`)
 * can still be released cleanly.
 * @param {unknown} value
 * @param {() => boolean} isOwned
 * @param {{fallbackNativePromise?: boolean, settleSupersededNativePromise?: boolean, onSupersededValue?: ((resolved: unknown) => void) | null, observeSuperseded?: (() => boolean) | null}} [options]
 * @returns {Promise<{value: unknown, superseded?: boolean}>}
 */
function awaitOwnedMediaValue(value, isOwned, options) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) {
        return Promise.resolve({ value });
    }
    const onSupersededValue = options && typeof options.onSupersededValue === "function" ? options.onSupersededValue : null;
    const observeSuperseded =
        options && typeof options.observeSuperseded === "function" ? options.observeSuperseded : null;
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
    const isSupersededOnFailure = () => {
        if (supersededObserved) return true;
        if (!observeSuperseded) return false;
        try {
            if (observeSuperseded()) {
                supersededObserved = true;
                return true;
            }
            return false;
        } catch {
            return false;
        }
    };
    /** @type {Set<unknown> | null} */
    const cleanedSupersededValues = onSupersededValue ? new Set() : null;
    /** @type {WeakSet<object>} */
    const supersededWrappers = new WeakSet();
    /**
     * Best-effort invocation of `onSupersededValue` for an abandoned non-Promise
     * value resolved from a custom thenable.
     * @param {unknown} resolved
     */
    const cleanupNonNativeResolved = (resolved) => {
        if (!onSupersededValue) return;
        if (cleanedSupersededValues) {
            if (cleanedSupersededValues.has(resolved)) return;
            cleanedSupersededValues.add(resolved);
        }
        try {
            onSupersededValue(resolved);
        } catch {
            // Best effort cleanup for abandoned resolved value.
        }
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
            attachMediaNativePromiseHandlers(
                target,
                (resolved) => {
                    if (ignoreLateSettlement) {
                        cleanupNonNativeResolved(resolved);
                        return;
                    }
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
    /**
     * Suppresses rejections on a native Promise without reading `.then`, and
     * forwards any late resolution to `onSupersededValue` when provided.
     * @param {unknown} target
     * @param {(() => unknown) | null} [onAfterThen=null]
     * @returns {boolean}
     */
    const cleanupAbandonedNative = (target, onAfterThen = null) => {
        if (
            onSupersededValue &&
            attachMediaNativePromiseHandlers(
                target,
                (resolved) => {
                    cleanupNonNativeResolved(resolved);
                },
                () => {},
                onAfterThen ? { onAfterAttach: onAfterThen } : null
            )
        ) {
            return true;
        }
        return suppressNativePromiseRejection(target, onAfterThen);
    };
    const createCleanupOwnershipObserver = (checkFailureSupersession = true) => {
        let failed = false;
        /** @type {unknown} */
        let error;
        let superseded = false;
        const observe = () => {
            if (failed || superseded) return;
            try {
                if (!checkOwned() || (checkFailureSupersession && isSupersededOnFailure())) {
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
     * @param {boolean} alreadyCleanedNative
     * @param {boolean} cleanupNonNative
     * @returns {Promise<{value: unknown, superseded?: boolean}>}
     */
    const settleSupersededAfterCleanup = (current, alreadyCleanedNative, cleanupNonNative) => {
        if (options && options.settleSupersededNativePromise) {
            const attachedNative = awaitNativePromise(current, null, true);
            if (attachedNative) {
                return attachedNative.promise;
            }
        }
        if (!alreadyCleanedNative && cleanupNonNative) {
            cleanupNonNativeResolved(current);
        }
        const supersededResult = { value: undefined, superseded: true };
        supersededWrappers.add(supersededResult);
        return Promise.resolve(supersededResult);
    };
    /**
     * @param {unknown} current
     * @param {boolean} cleanupNonNative
     * @returns {Promise<{value: unknown, superseded?: boolean}>}
     */
    const settleSuperseded = (current, cleanupNonNative) => {
        if (options && options.settleSupersededNativePromise) {
            const attachedNative = awaitNativePromise(current, null, true);
            if (attachedNative) {
                return attachedNative.promise;
            }
        }
        if (!cleanupAbandonedNative(current) && cleanupNonNative) {
            cleanupNonNativeResolved(current);
        }
        const supersededResult = { value: undefined, superseded: true };
        supersededWrappers.add(supersededResult);
        return Promise.resolve(supersededResult);
    };
    /**
     * @param {unknown} current
     * @param {Set<unknown> | null} seen
     * @param {boolean} fromFinish
     * @returns {Promise<{value: unknown, superseded?: boolean}>}
     */
    const awaitValue = (current, seen, fromFinish) => {
        if (!current || (typeof current !== "object" && typeof current !== "function")) {
            return Promise.resolve({ value: current });
        }
        let owned;
        try {
            owned = checkOwned();
        } catch (error) {
            ownershipErrors.add(error);
            if (!cleanupAbandonedNative(current) && (fromFinish || !hasPossibleMediaThenProperty(current))) {
                cleanupNonNativeResolved(current);
            }
            return Promise.reject(error);
        }
        if (!owned) {
            return settleSuperseded(current, fromFinish || !hasPossibleMediaThenProperty(current));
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
                if (!cleanupAbandonedNative(current)) {
                    cleanupNonNativeResolved(current);
                }
                return Promise.reject(ownershipError);
            }
            if (!stillOwned || isSupersededOnFailure()) {
                return settleSuperseded(current, true);
            }
            const cleanupState = createCleanupOwnershipObserver();
            const cleanedNative = cleanupAbandonedNative(current, cleanupState.observe);
            if (!cleanedNative) {
                cleanupNonNativeResolved(current);
            }
            if (cleanupState.hasFailed()) {
                return Promise.reject(cleanupState.getError());
            }
            if (cleanupState.isSuperseded()) {
                return settleSupersededAfterCleanup(current, cleanedNative, false);
            }
            return Promise.reject(error);
        }
        try {
            owned = checkOwned();
        } catch (error) {
            ownershipErrors.add(error);
            if (!cleanupAbandonedNative(current) && typeof then !== "function") {
                cleanupNonNativeResolved(current);
            }
            return Promise.reject(error);
        }
        if (!owned) {
            return settleSuperseded(current, typeof then !== "function");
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
                    if (!cleanupAbandonedNative(current)) {
                        cleanupNonNativeResolved(current);
                    }
                    return Promise.reject(ownershipError);
                }
                if (supersededDuringAttach) {
                    return settleSuperseded(current, true);
                }
                let stillOwned;
                try {
                    stillOwned = checkOwned();
                } catch (error) {
                    ownershipErrors.add(error);
                    if (!cleanupAbandonedNative(current)) {
                        cleanupNonNativeResolved(current);
                    }
                    return Promise.reject(error);
                }
                if (!stillOwned || isSupersededOnFailure()) {
                    return settleSuperseded(current, true);
                }
            }
            const cleanupState = createCleanupOwnershipObserver();
            const isNativePromise = cleanupAbandonedNative(current, cleanupState.observe);
            if (cleanupState.hasFailed()) {
                if (!isNativePromise) {
                    cleanupNonNativeResolved(current);
                }
                return Promise.reject(cleanupState.getError());
            }
            if (cleanupState.isSuperseded()) {
                return settleSupersededAfterCleanup(current, isNativePromise, true);
            }
            if (isNativePromise) {
                const supersededResult = { value: undefined, superseded: true };
                supersededWrappers.add(supersededResult);
                return Promise.resolve(supersededResult);
            }
            return Promise.resolve({ value: current });
        }
        const isNativeThen = then === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(current, then);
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
                attachMediaNativePromiseHandlers(
                    current,
                    (resolved) => {
                        if (ignoreLateSettlement) {
                            cleanupNonNativeResolved(resolved);
                            return;
                        }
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
                cleanupAbandonedNative(current);
                return Promise.reject(ownershipError);
            }
            if (supersededDuringAttach) {
                return settleSuperseded(current, false);
            }
            let stillOwned;
            try {
                stillOwned = checkOwned();
            } catch (error) {
                ownershipErrors.add(error);
                cleanupAbandonedNative(current);
                return Promise.reject(error);
            }
            if (!stillOwned || isSupersededOnFailure()) {
                return settleSuperseded(current, false);
            }
            const cleanupState = createCleanupOwnershipObserver();
            const cleanedNative = cleanupAbandonedNative(current, cleanupState.observe);
            if (cleanupState.hasFailed()) {
                return Promise.reject(cleanupState.getError());
            }
            if (cleanupState.isSuperseded()) {
                return settleSupersededAfterCleanup(current, cleanedNative, false);
            }
            return Promise.reject(hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers"));
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            let outerSettled = false;
            let failed = false;
            let handedToCaller = false;
            /** @type {unknown} */
            let handedValue;
            let hasPendingNative = false;
            /** @type {unknown} */
            let pendingNativeValue;
            let settlingSupersededNative = false;
            let inThenCall = true;
            /** @type {{kind: "primitive", resolved: unknown} | {kind: "superseded", cleanupValue: boolean, resolved: unknown} | {kind: "reject", error: unknown, isOwnershipError: boolean} | null} */
            let deferredSyncOutcome = null;
            const flushPendingNative = () => {
                if (!hasPendingNative) return;
                const nativeResolved = pendingNativeValue;
                hasPendingNative = false;
                pendingNativeValue = undefined;
                if (failed || !handedToCaller || !Object.is(handedValue, nativeResolved)) {
                    cleanupNonNativeResolved(nativeResolved);
                }
            };
            /** @param {unknown} error */
            const rejectNow = (error) => {
                if (outerSettled) return;
                failed = true;
                outerSettled = true;
                flushPendingNative();
                reject(error);
            };
            const resolveSupersededNow = () => {
                if (outerSettled) return;
                outerSettled = true;
                flushPendingNative();
                const supersededResult = { value: undefined, superseded: true };
                supersededWrappers.add(supersededResult);
                resolve(supersededResult);
            };
            /**
             * @param {unknown} target
             * @param {boolean} [alreadyCleanedNative=false]
             */
            const resolveSupersededTarget = (target, alreadyCleanedNative = false) => {
                if (options && options.settleSupersededNativePromise) {
                    const attachedNative = awaitNativePromise(target, null, true);
                    if (attachedNative) {
                        settlingSupersededNative = true;
                        const chainedSuperseded = Promise.prototype.then.call(
                            attachedNative.promise,
                            (wrapped) => {
                                if (outerSettled) return;
                                outerSettled = true;
                                flushPendingNative();
                                resolve(wrapped);
                            },
                            (supErr) => {
                                rejectNow(supErr);
                            }
                        );
                        if (chainedSuperseded !== attachedNative.promise) {
                            suppressNativePromiseRejection(chainedSuperseded);
                        }
                        return;
                    }
                }
                if (!alreadyCleanedNative) {
                    cleanupAbandonedNative(target);
                }
                resolveSupersededNow();
            };
            /**
             * Watches a native Promise whose own `.then` was shadowed so late
             * native fulfillment still runs `onSupersededValue` whenever the
             * shadowed `.then` rejected, resolved to a different value, or was
             * superseded, while leaving active streams from delegating spies
             * untouched.
             * @param {unknown} target
             * @param {(() => unknown) | null} [onAfterAttach=observeSupersededQuietly]
             * @returns {boolean}
             */
            const watchAbandonedNative = (target, onAfterAttach = observeSupersededQuietly) => {
                const observer = typeof onAfterAttach === "function" ? onAfterAttach : observeSupersededQuietly;
                if (
                    onSupersededValue &&
                    attachMediaNativePromiseHandlers(
                        target,
                        (nativeResolved) => {
                            if (settlingSupersededNative) return;
                            if (!outerSettled) {
                                if (supersededObserved) {
                                    cleanupNonNativeResolved(nativeResolved);
                                    return;
                                }
                                if (!settled) {
                                    let supersededNow;
                                    try {
                                        supersededNow = !checkOwned();
                                    } catch {
                                        supersededNow = true;
                                    }
                                    if (supersededNow) {
                                        cleanupNonNativeResolved(nativeResolved);
                                        return;
                                    }
                                }
                                hasPendingNative = true;
                                pendingNativeValue = nativeResolved;
                                return;
                            }
                            if (failed || !handedToCaller || !Object.is(handedValue, nativeResolved)) {
                                cleanupNonNativeResolved(nativeResolved);
                            }
                        },
                        () => {},
                        { onAfterAttach: observer }
                    )
                ) {
                    return true;
                }
                return suppressNativePromiseRejection(target, observer);
            };
            /** @param {unknown} resolved */
            const finish = (resolved) => {
                if (settled) return;
                settled = true;
                if (outerSettled) {
                    if (!cleanupAbandonedNative(resolved)) {
                        cleanupNonNativeResolved(resolved);
                    }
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
                        if (!stillOwned || isSupersededOnFailure()) {
                            if (inThenCall) {
                                deferredSyncOutcome = {
                                    kind: "superseded",
                                    cleanupValue: false,
                                    resolved: undefined,
                                };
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
                        const nested = awaitValue(resolved, nextSeen, true);
                        const chainedNested = Promise.prototype.then.call(
                            nested,
                            (wrapped) => {
                                const wasSuperseded = Boolean(
                                    wrapped && typeof wrapped === "object" && supersededWrappers.has(wrapped)
                                );
                                if (outerSettled) {
                                    if (!wasSuperseded) {
                                        cleanupNonNativeResolved(
                                            wrapped && typeof wrapped === "object" ? wrapped.value : undefined
                                        );
                                    }
                                    return;
                                }
                                if (!wasSuperseded && supersededObserved) {
                                    cleanupNonNativeResolved(
                                        wrapped && typeof wrapped === "object" ? wrapped.value : undefined
                                    );
                                    resolveSupersededNow();
                                    return;
                                }
                                handedToCaller = !wasSuperseded;
                                handedValue =
                                    !wasSuperseded && wrapped && typeof wrapped === "object"
                                        ? wrapped.value
                                        : undefined;
                                outerSettled = true;
                                flushPendingNative();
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
                            suppressNativePromiseRejection(chainedNested);
                        }
                    } catch (error) {
                        if (!cleanupAbandonedNative(resolved)) {
                            cleanupNonNativeResolved(resolved);
                        }
                        rejectNow(error);
                    }
                    return;
                }
                let stillOwned;
                try {
                    stillOwned = checkOwned();
                } catch (ownershipError) {
                    ownershipErrors.add(ownershipError);
                    cleanupNonNativeResolved(resolved);
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "reject", error: ownershipError, isOwnershipError: true };
                    } else {
                        rejectNow(ownershipError);
                    }
                    return;
                }
                if (!stillOwned) {
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "superseded", cleanupValue: true, resolved };
                    } else {
                        cleanupNonNativeResolved(resolved);
                        if (options && options.settleSupersededNativePromise) {
                            resolveSupersededTarget(current);
                        } else {
                            resolveSupersededNow();
                        }
                    }
                    return;
                }
                if (inThenCall) {
                    deferredSyncOutcome = { kind: "primitive", resolved };
                    return;
                }
                handedToCaller = true;
                handedValue = resolved;
                outerSettled = true;
                flushPendingNative();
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
                if (!stillOwned || isSupersededOnFailure()) {
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "superseded", cleanupValue: false, resolved: undefined };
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
            const discardDeferredSyncOutcome = () => {
                const outcome = deferredSyncOutcome;
                deferredSyncOutcome = null;
                if (
                    outcome &&
                    (outcome.kind === "primitive" || (outcome.kind === "superseded" && outcome.cleanupValue))
                ) {
                    cleanupNonNativeResolved(outcome.resolved);
                }
            };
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
                    if (outcome.kind === "primitive" || (outcome.kind === "superseded" && outcome.cleanupValue)) {
                        cleanupNonNativeResolved(outcome.resolved);
                    }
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
                handedToCaller = true;
                handedValue = outcome.resolved;
                outerSettled = true;
                flushPendingNative();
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
                        rejectNow(ownershipError);
                        watchAbandonedNative(current);
                        return;
                    }
                    if (!stillOwned || isSupersededOnFailure()) {
                        settled = true;
                        resolveSupersededTarget(current);
                        return;
                    }
                    settled = true;
                    const cleanupState = createCleanupOwnershipObserver();
                    watchAbandonedNative(current, cleanupState.observe);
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
                        discardDeferredSyncOutcome();
                        rejectNow(ownershipError);
                        watchAbandonedNative(current);
                        return;
                    }
                    isSupersededOnFailure();
                }
                if (isDeferredOwnershipError()) {
                    flushDeferredSyncOutcome(false);
                    watchAbandonedNative(current);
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
                            watchAbandonedNative(current);
                        }
                        return;
                    }
                    const cleanupState = createCleanupOwnershipObserver();
                    watchAbandonedNative(current, cleanupState.observe);
                    if (cleanupState.hasFailed()) {
                        discardDeferredSyncOutcome();
                        rejectNow(cleanupState.getError());
                        return;
                    }
                    flushDeferredSyncOutcome(true);
                    return;
                }
                watchAbandonedNative(current);
                return;
            }
            inThenCall = false;
            if (!isDeferredOwnershipError()) {
                try {
                    checkOwned();
                } catch (ownershipError) {
                    ownershipErrors.add(ownershipError);
                    discardDeferredSyncOutcome();
                    rejectNow(ownershipError);
                    watchAbandonedNative(current);
                    if (chained !== current) {
                        suppressNativePromiseRejection(chained);
                    }
                    return;
                }
            }
            if (isDeferredOwnershipError()) {
                flushDeferredSyncOutcome(false);
                watchAbandonedNative(current);
                if (chained !== current) {
                    suppressNativePromiseRejection(chained);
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
                        suppressNativePromiseRejection(chained);
                    }
                    if (!flushDeferredSyncOutcome(false)) {
                        watchAbandonedNative(current);
                    }
                    return;
                }
                const cleanupState = createCleanupOwnershipObserver(pendingOutcome.kind === "reject");
                watchAbandonedNative(current, cleanupState.observe);
                if (chained !== current) {
                    suppressNativePromiseRejection(chained, cleanupState.observe);
                }
                if (cleanupState.hasFailed()) {
                    discardDeferredSyncOutcome();
                    rejectNow(cleanupState.getError());
                    return;
                }
                flushDeferredSyncOutcome(true);
                return;
            }
            watchAbandonedNative(current);
            if (chained !== current) {
                suppressNativePromiseRejection(chained, observeSupersededQuietly);
            }
        });
    };
    return awaitValue(value, null, false);
}

/**
 * Calls `console[method](...args)` on a best-effort basis without letting a
 * missing, non-object, or throwing `console` / method abort callers or teardown.
 * @param {"log" | "warn" | "error"} method
 * @param {...unknown} args
 */
function callMediaConsoleQuietly(method, ...args) {
    try {
        const consoleObj = console;
        if (!consoleObj || (typeof consoleObj !== "object" && typeof consoleObj !== "function")) {
            return;
        }
        const fn = consoleObj[method];
        if (typeof fn === "function") {
            suppressNativePromiseRejection(fn.apply(consoleObj, args));
        }
    } catch {
        // Best effort; ignore missing or throwing console methods.
    }
}

/** @param {...unknown} args */
function logMediaQuietly(...args) {
    callMediaConsoleQuietly("log", ...args);
}

/** @param {...unknown} args */
function warnMediaQuietly(...args) {
    callMediaConsoleQuietly("warn", ...args);
}

/** @param {...unknown} args */
function errorMediaQuietly(...args) {
    callMediaConsoleQuietly("error", ...args);
}

/**
 * Best-effort close of an AudioContext. Tolerates throwing `.state` getters,
 * missing/throwing `close()`, non-Promise return values, and rejections.
 * @param {AudioContext | null | undefined} audioContext
 * @param {string} [errorMessage]
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function closeAudioContext(audioContext, errorMessage, isStillOwned = null) {
    if (!audioContext) return;
    const state = readAudioContextState(audioContext);
    let owned = isOwnedForLog(isStillOwned);
    if (state === "closed") return;
    const checkOwned = isStillOwned
        ? () => {
              if (owned && !isOwnedForLog(isStillOwned)) {
                  owned = false;
              }
              return owned;
          }
        : null;
    let closeResult;
    try {
        const close = audioContext.close;
        if (checkOwned) checkOwned();
        if (typeof close !== "function") return;
        closeResult = close.call(audioContext);
    } catch (error) {
        if (errorMessage && (!checkOwned || checkOwned())) {
            errorMediaQuietly(errorMessage, error);
        }
        return;
    }
    suppressPromiseRejection(closeResult, checkOwned);
}

/**
 * Best-effort disconnect of an AudioWorkletNode from the audio graph.
 * Tolerates missing/throwing `disconnect()` and one-shot `disconnect` getters.
 * @param {AudioWorkletNode | null | undefined} workletNode
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function disconnectAudioWorkletNode(workletNode, isStillOwned = null) {
    if (!workletNode) return;
    let owned = isOwnedForLog(isStillOwned);
    const checkOwned = () => {
        if (owned && !isOwnedForLog(isStillOwned)) {
            owned = false;
        }
        return owned;
    };
    try {
        const disconnect = /** @type {unknown} */ (workletNode.disconnect);
        checkOwned();
        if (typeof disconnect === "function") {
            disconnect.call(workletNode);
            checkOwned();
        }
    } catch (error) {
        if (checkOwned()) {
            errorMediaQuietly("Error disconnecting audio output node:", error);
        }
    }
}

/**
 * Best-effort teardown of an AudioWorkletNode's error handler and audio graph
 * connection. Tolerates throwing setters, missing/throwing `disconnect()`, and
 * one-shot `disconnect` getters.
 * @param {AudioWorkletNode | null | undefined} workletNode
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function releaseAudioWorkletNode(workletNode, isStillOwned = null) {
    if (!workletNode) return;
    let owned = isOwnedForLog(isStillOwned);
    const checkOwned = () => {
        if (owned && !isOwnedForLog(isStillOwned)) {
            owned = false;
        }
        return owned;
    };
    try {
        workletNode.onprocessorerror = null;
    } catch (error) {
        if (checkOwned()) {
            errorMediaQuietly("Error clearing audio output error handler:", error);
        }
    }
    disconnectAudioWorkletNode(workletNode, checkOwned);
}

/**
 * Best-effort clearInterval that treats timer ID 0 as valid and ignores throws.
 * @param {unknown} interval
 */
function clearIntervalQuietly(interval) {
    if (interval !== null && interval !== undefined) {
        try {
            clearInterval(/** @type {ReturnType<typeof setInterval>} */ (interval));
        } catch {
            // Best effort; continue teardown even if clearInterval throws.
        }
    }
}

/**
 * Best-effort clearTimeout that treats timer ID 0 as valid and ignores throws.
 * @param {unknown} timer
 */
function clearTimeoutQuietly(timer) {
    if (timer !== null && timer !== undefined) {
        try {
            clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (timer));
        } catch {
            // Best effort; continue teardown even if clearTimeout throws.
        }
    }
}

/**
 * Best-effort cancelAnimationFrame that treats frame ID 0 as valid and ignores throws.
 * @param {unknown} frame
 */
function cancelAnimationFrameQuietly(frame) {
    if (frame !== null && frame !== undefined) {
        try {
            cancelAnimationFrame(/** @type {number} */ (frame));
        } catch {
            // Best effort; continue teardown even if cancelAnimationFrame throws.
        }
    }
}

/**
 * Best-effort property read during teardown so a throwing getter does not
 * abort releasing other resources.
 * @template T
 * @param {() => T} read
 * @returns {T | null}
 */
function readTeardownField(read) {
    try {
        return read();
    } catch {
        return null;
    }
}

/**
 * Best-effort state mutation during teardown so a throwing setter or frozen
 * instance does not abort releasing resources.
 * @param {() => void} write
 */
function writeTeardownField(write) {
    try {
        write();
    } catch {
        // Best effort; continue teardown even if mutating state throws.
    }
}

/** @type {Record<"generation" | "micGeneration" | "videoGeneration", WeakMap<object, number>>} */
const mediaGenerationCounts = {
    generation: new WeakMap(),
    micGeneration: new WeakMap(),
    videoGeneration: new WeakMap(),
};

/**
 * Computes the next finite monotonic generation number for a media manager
 * field, recovering from deleted, non-numeric, non-finite, or
 * precision-saturated (`raw + 1 === raw`) values via the private monotonic
 * counter `count`.
 * @param {unknown} raw
 * @param {number} count
 * @returns {number}
 */
function nextMediaGenerationValue(raw, count) {
    const base = typeof raw === "number" && Number.isFinite(raw) && raw + 1 !== raw ? raw : count - 1;
    return base + 1;
}

/**
 * Advances a media manager generation counter to a finite monotonic number
 * during strict start/claim flows, skipping the write if a re-entrant call
 * superseded this claim while reading the getter.
 * @param {object} target
 * @param {"generation" | "micGeneration" | "videoGeneration"} key
 * @param {(() => boolean) | null} [shouldWrite]
 * @returns {number}
 */
function claimMediaGeneration(target, key, shouldWrite) {
    "use strict";
    const map = mediaGenerationCounts[key];
    const count = isWeakKey(target) ? (map.get(target) || 0) + 1 : 1;
    if (isWeakKey(target)) {
        map.set(target, count);
    }
    const raw = /** @type {Record<string, unknown>} */ (target)[key];
    const next = nextMediaGenerationValue(raw, count);
    if ((isWeakKey(target) && map.get(target) !== count) || (typeof shouldWrite === "function" && !shouldWrite())) {
        return next;
    }
    /** @type {Record<string, unknown>} */ (target)[key] = next;
    return next;
}

/**
 * Best-effort teardown/invalidation counterpart to `claimMediaGeneration()`:
 * advances a media manager generation counter to a finite monotonic number,
 * skips writing back if a re-entrant call superseded this bump while reading
 * the getter, and swallows getter/setter/frozen-instance throws so teardown
 * continues releasing resources.
 * @param {object} target
 * @param {"generation" | "micGeneration" | "videoGeneration"} key
 * @param {(() => boolean) | null} [shouldWrite]
 */
function bumpMediaGeneration(target, key, shouldWrite = null) {
    writeTeardownField(() => {
        claimMediaGeneration(target, key, shouldWrite);
    });
}

/**
 * Clears `target[key]` to `null` via `writeTeardownField()` when its current
 * value equals `expectedValue` or cannot be read (throwing getter), while
 * preserving readable replacement values. Pass `canClearOnReadError` returning
 * `false` when a readable peer field proves a newer owner replaced the slot,
 * and `shouldClearAfterRead` returning `false` when ownership was already
 * superseded on entry or reading `target[key]` triggered a re-entrant
 * replacement or teardown that took ownership.
 * @param {object} target
 * @param {string} key
 * @param {*} expectedValue
 * @param {(() => boolean) | null} [canClearOnReadError]
 * @param {(() => boolean) | null} [shouldClearAfterRead]
 * @returns {boolean} True when the field matched or was unreadable without replacement.
 */
function clearOwnedMediaField(target, key, expectedValue, canClearOnReadError = null, shouldClearAfterRead = null) {
    if (typeof shouldClearAfterRead === "function" && !shouldClearAfterRead()) {
        return false;
    }
    let shouldClear;
    try {
        shouldClear = /** @type {Record<string, unknown>} */ (target)[key] === expectedValue;
    } catch {
        if (typeof shouldClearAfterRead === "function" && !shouldClearAfterRead()) {
            return false;
        }
        shouldClear = typeof canClearOnReadError === "function" ? Boolean(canClearOnReadError()) : true;
    }
    if (shouldClear && typeof shouldClearAfterRead === "function") {
        shouldClear = Boolean(shouldClearAfterRead());
    }
    if (shouldClear) {
        writeTeardownField(() => {
            /** @type {Record<string, unknown>} */ (target)[key] = null;
        });
    }
    return shouldClear;
}

/**
 * Doubles a prior backoff delay in milliseconds, resetting non-positive or
 * non-finite values to 1000 ms and capping at 30000 ms.
 * @param {unknown} previousDelayMs
 * @returns {number}
 */
function nextBackoffDelayMs(previousDelayMs) {
    const prev =
        typeof previousDelayMs === "number" && Number.isFinite(previousDelayMs) && previousDelayMs > 0
            ? previousDelayMs
            : 0;
    return Math.min(30000, prev * 2 || 1000);
}

/**
 * Returns `true` when `value` is an Array (returning `false` for revoked
 * Proxies instead of throwing from `Array.isArray()`).
 * @param {unknown} value
 * @returns {value is any[]}
 */
function isArrayValue(value) {
    try {
        return Array.isArray(value);
    } catch {
        return false;
    }
}

/**
 * Reads an array's `.length` once and returns a validated non-negative
 * integer, or `null` if reading `.length` throws or yields a non-finite /
 * negative value.
 * @param {any} items
 * @returns {number | null}
 */
function readArrayLength(items) {
    try {
        const length = items.length;
        return typeof length === "number" && Number.isFinite(length) && length >= 0 ? Math.floor(length) : null;
    } catch {
        return null;
    }
}

/**
 * Copies readable elements from an array (or array-like Proxy) up to `length`
 * into a plain array, guarding throwing `in` and index getters and skipping
 * holes.
 * @param {any} items
 * @param {number} length
 * @returns {any[]}
 */
function copyArrayItems(items, length) {
    /** @type {any[]} */
    const copy = [];
    for (let i = 0; i < length; i++) {
        try {
            if (i in items) {
                copy.push(items[i]);
            }
        } catch {
            // Skip unreadable array slot.
        }
    }
    return copy;
}

/**
 * Normalizes a byte count to a non-negative finite number, returning `0` for
 * `NaN`, non-finite, negative, or non-number values.
 * @param {unknown} value
 * @returns {number}
 */
function normalizeByteCount(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Safely reads `video.currentTime`, returning `null` if the getter throws or
 * produces a non-finite value.
 * @param {HTMLVideoElement} video
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {number | null}
 */
function readVideoCurrentTime(video, isStillOwned = null) {
    try {
        const currentTime = video.currentTime;
        return typeof currentTime === "number" && Number.isFinite(currentTime) ? currentTime : null;
    } catch (e) {
        if (isOwnedForLog(isStillOwned)) {
            warnMediaQuietly("Error reading video currentTime:", e);
        }
        return null;
    }
}

/**
 * Safely reads a boolean option property from `options`, returning
 * `defaultValue` when `options` is nullish, non-object, a revoked Proxy, or
 * its property getter throws or returns `undefined`.
 * @param {unknown} options
 * @param {string} key
 * @param {boolean} defaultValue
 * @returns {boolean}
 */
function readBooleanOption(options, key, defaultValue) {
    if (!options || (typeof options !== "object" && typeof options !== "function")) {
        return defaultValue;
    }
    try {
        const value = /** @type {Record<string, unknown>} */ (options)[key];
        return value === undefined ? defaultValue : Boolean(value);
    } catch {
        return defaultValue;
    }
}

/**
 * Reads `performance.now()` safely with single bound lookups, returning `NaN`
 * when `performance` or `performance.now` is missing, non-function, throws, or
 * returns a non-number.
 * @returns {number}
 */
function readMediaPerformanceNow() {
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
 * Counts close() / teardown runs per LiveAudioOutputManager so
 * _initializeAudioContext(), processorFailed(), and backOff() detect
 * re-entrant close() or processorFailed() calls across synchronous
 * constructors, callbacks, and setters even when frozen.
 * @type {WeakMap<object, number>}
 */
const audioOutputCloseCounts = new WeakMap();

/**
 * Counts synthetic audioOutputCloseCounts bumps made by runAudioOutputMethod()
 * for non-delegating `close` overrides so delegation checks only report true
 * when LiveAudioOutputManager.prototype.close itself actually ran.
 * @type {WeakMap<object, number>}
 */
const audioOutputSyntheticCloseCounts = new WeakMap();

/**
 * Returns the count of non-synthetic close bumps on a LiveAudioOutputManager so
 * `runAudioOutputMethodIf(manager, "close", ...)` predicates still fall back to
 * `LiveAudioOutputManager.prototype.close` after an inner synthetic close bump
 * while skipping fallback when a real close ran.
 * @param {object} manager
 * @returns {number}
 */
function readAudioOutputRealCloseCount(manager) {
    return (audioOutputCloseCounts.get(manager) || 0) - (audioOutputSyntheticCloseCounts.get(manager) || 0);
}

/**
 * Counts resume() runs per LiveAudioOutputManager so processorFailed(),
 * backOff(), and reportFailure() detect re-entrant resume() calls even when
 * resume() does not call close() or start a new initialization.
 * @type {WeakMap<object, number>}
 */
const audioOutputResumeCounts = new WeakMap();

/**
 * Counts _initializeAudioContext() attempts per LiveAudioOutputManager so a
 * nested initialization supersedes an outer one cleanly.
 * @type {WeakMap<object, number>}
 */
const audioOutputInitCounts = new WeakMap();

/**
 * Counts processorFailed() runs per LiveAudioOutputManager so rollback checks
 * distinguish a reset via close()/resume() from a nested crash.
 * @type {WeakMap<object, number>}
 */
const audioOutputCrashCounts = new WeakMap();

/**
 * Counts backOff() runs per LiveAudioOutputManager so rollback checks
 * distinguish a reset via close()/resume() from a nested backoff.
 * @type {WeakMap<object, number>}
 */
const audioOutputBackOffCounts = new WeakMap();

/**
 * Counts reportFailure() runs per LiveAudioOutputManager so rollback checks
 * distinguish a reset via close()/resume() from a nested failure report.
 * @type {WeakMap<object, number>}
 */
const audioOutputReportCounts = new WeakMap();

/**
 * Counts resumeContext() runs per LiveAudioOutputManager so
 * runAudioOutputMethod() does not invoke prototype.resumeContext a second time
 * when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const audioOutputResumeContextCounts = new WeakMap();

/**
 * Counts _resumeAudioContext() runs per LiveAudioOutputManager so
 * runAudioOutputMethod() does not invoke prototype._resumeAudioContext a second
 * time when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const audioOutputResumeAudioContextCounts = new WeakMap();

/**
 * Counts _closeAudioContext() runs per AudioContext on LiveAudioOutputManager
 * so close(), _initializeAudioContext(), and processorFailed() do not invoke
 * closeAudioContext() a second time when a throwing override already delegated
 * to prototype._closeAudioContext for that context.
 * @type {WeakMap<object, number>}
 */
const audioOutputContextCloseCounts = new WeakMap();

/**
 * Counts _closeAudioContext() runs per LiveAudioOutputManager so a null-context
 * getter that already delegated to prototype._closeAudioContext does not run a
 * stale returned handler.
 * @type {WeakMap<object, number>}
 */
const audioOutputCloseContextCalls = new WeakMap();

/**
 * Counts _initializeAudioContext()'s own pre-init teardown close() calls for
 * externally closed contexts so playAudioChunk() distinguishes that cleanup
 * from an external or re-entrant close().
 * @type {WeakMap<object, number>}
 */
const audioOutputSelfCloseCounts = new WeakMap();

/**
 * Counts _initializeAudioContext()'s own failure backOff() calls so
 * playAudioChunk() and resumeContext() distinguish an initialization's own
 * failure backoff from an external or re-entrant backOff().
 * @type {WeakMap<object, number>}
 */
const audioOutputSelfBackOffCounts = new WeakMap();

/**
 * Marks ready/rejected promises that have been superseded by close(),
 * processorFailed(), or a superseded _initializeAudioContext() attempt so
 * playAudioChunk() and clear() do not post to closed worklets or report them as
 * player failures (even when this.ready is frozen or non-writable).
 * @type {WeakSet<object>}
 */
const supersededAudioOutputPromises = new WeakSet();

/**
 * Maximum number of 24 kHz PCM samples queued in the output worklet while its
 * AudioContext stays suspended or interrupted (~1.0 s = 96 KB). Keeps initial
 * chunks intact across a normal async resume() while preventing unbounded
 * memory growth and stale audio replay if autoplay policy blocks playback.
 */
const MAX_SUSPENDED_AUDIO_SAMPLES = 24000;

/**
 * Tracks how many PCM samples have been posted to each output AudioWorkletNode
 * while its AudioContext remained suspended/interrupted so playAudioChunk() can
 * clear stale audio once the bounded budget would be exceeded.
 * @type {WeakMap<object, number>}
 */
const audioOutputSuspendedSamples = new WeakMap();

/**
 * Tracks the latest ready promise stored by `_initializeAudioContext()` per
 * manager so `close()` and `processorFailed()` can mark it superseded without
 * invoking accessor getters on `this.ready`.
 * @type {WeakMap<object, object>}
 */
const audioOutputLastReady = new WeakMap();

/**
 * Tracks managers currently executing a `this.ready` read inside
 * `LiveAudioOutputManager` so a re-entrant `close()` invoked from a custom
 * `this.ready` getter does not re-enter the getter or recurse infinitely.
 * @type {WeakSet<object>}
 */
const readingAudioOutputReady = new WeakSet();

/**
 * Reads `manager.ready` inside `readTeardownField()` while guarding against
 * re-entrant `this.ready` reads from `close()`.
 * @param {LiveAudioOutputManager} manager
 * @returns {Promise<AudioWorkletNode> | null}
 */
function readAudioOutputReady(manager) {
    const track = isWeakKey(manager);
    const alreadyReading = track && readingAudioOutputReady.has(manager);
    if (track && !alreadyReading) {
        readingAudioOutputReady.add(manager);
    }
    try {
        return readTeardownField(() => manager.ready);
    } finally {
        if (track && !alreadyReading) {
            readingAudioOutputReady.delete(manager);
        }
    }
}

/**
 * Marks a manager's current ready promise as superseded without invoking
 * accessor getters on `this.ready` (which may be one-shot or re-entrantly call
 * `close()`).
 * @param {object} manager
 * @param {unknown} [cachedReady]
 * @param {(() => boolean) | null} [isStillOwned]
 */
function markAudioOutputReadySuperseded(manager, cachedReady, isStillOwned = null) {
    if (isStillOwned && !isStillOwned()) return;
    if (isWeakKey(cachedReady)) {
        supersededAudioOutputPromises.add(cachedReady);
    }
    const lastReady = audioOutputLastReady.get(manager);
    if (isWeakKey(lastReady)) {
        supersededAudioOutputPromises.add(lastReady);
        audioOutputLastReady.delete(manager);
    }
    /** @type {PropertyDescriptor | null} */
    let desc = null;
    try {
        desc = Object.getOwnPropertyDescriptor(manager, "ready") || null;
    } catch {
        // Proxy with throwing getOwnPropertyDescriptor trap; best effort.
    }
    if (isStillOwned && !isStillOwned()) return;
    if (desc && "value" in desc && isWeakKey(desc.value)) {
        supersededAudioOutputPromises.add(desc.value);
    }
}

/**
 * Tracks active _initializeAudioContext() and processorFailed() runs per
 * manager so close() and processorFailed() mark closed contexts and
 * disconnected worklet nodes and teardown/rollback never double-closes or
 * double-disconnects.
 * @type {WeakMap<object, Set<{ audioContext: unknown, closed: boolean, workletNode: unknown, nodeReleased: boolean }>>}
 */
const activeAudioOutputInits = new WeakMap();

/**
 * @param {object} manager
 * @param {{ audioContext: unknown, closed: boolean, workletNode: unknown, nodeReleased: boolean }} record
 */
function registerAudioOutputInit(manager, record) {
    let set = activeAudioOutputInits.get(manager);
    if (!set) {
        set = new Set();
        activeAudioOutputInits.set(manager, set);
    }
    set.add(record);
}

/**
 * @param {object} manager
 * @param {{ audioContext: unknown, closed: boolean, workletNode: unknown, nodeReleased: boolean }} record
 */
function unregisterAudioOutputInit(manager, record) {
    const set = activeAudioOutputInits.get(manager);
    if (!set) return;
    set.delete(record);
    if (set.size === 0) {
        activeAudioOutputInits.delete(manager);
    }
}

/**
 * @param {object} manager
 * @param {unknown} audioContext
 */
function markAudioOutputContextClosed(manager, audioContext) {
    if (!audioContext) return;
    const set = activeAudioOutputInits.get(manager);
    if (!set) return;
    for (const rec of set) {
        if (rec.audioContext === audioContext) {
            rec.closed = true;
        }
    }
}

/**
 * @param {object} manager
 * @param {unknown} workletNode
 */
function markAudioOutputWorkletReleased(manager, workletNode) {
    if (!workletNode) return;
    const set = activeAudioOutputInits.get(manager);
    if (!set) return;
    for (const rec of set) {
        if (rec.workletNode === workletNode) {
            rec.nodeReleased = true;
        }
    }
}

/**
 * Returns `true` when an active init/teardown run on `manager` has already
 * marked `audioContext` as closing or closed.
 * @param {object} manager
 * @param {unknown} audioContext
 * @returns {boolean}
 */
function isAudioOutputContextClosed(manager, audioContext) {
    if (!audioContext) return false;
    const set = activeAudioOutputInits.get(manager);
    if (!set) return false;
    for (const rec of set) {
        if (rec.audioContext === audioContext && rec.closed) {
            return true;
        }
    }
    return false;
}

/**
 * Returns `true` when an active init/teardown run on `manager` has already
 * marked `workletNode` as released (disconnecting or disconnected).
 * @param {object} manager
 * @param {unknown} workletNode
 * @returns {boolean}
 */
function isAudioOutputWorkletReleased(manager, workletNode) {
    if (!workletNode) return false;
    const set = activeAudioOutputInits.get(manager);
    if (!set) return false;
    for (const rec of set) {
        if (rec.workletNode === workletNode && rec.nodeReleased) {
            return true;
        }
    }
    return false;
}

/**
 * Runs a LiveAudioOutputManager cleanup or recovery helper in isolation,
 * falling back to the prototype method if the property getter throws, is not a
 * function, or throws during execution (without double-running when the
 * prototype itself ran). Aborts before invoking the method or prototype
 * fallback if a re-entrant lifecycle call or `shouldRun` predicate changes
 * ownership.
 * @param {LiveAudioOutputManager} manager
 * @param {"close" | "resumeContext" | "_resumeAudioContext" | "reportFailure" | "backOff"} methodName
 * @param {(() => boolean) | null} shouldRun
 * @param {...any} args
 * @returns {boolean}
 */
function runAudioOutputMethodIf(manager, methodName, shouldRun, ...args) {
    if (shouldRun && !shouldRun()) return false;
    const fallback = /** @type {(...a: any[]) => any} */ (LiveAudioOutputManager.prototype[methodName]);
    const beforeCloseCount = audioOutputCloseCounts.get(manager) || 0;
    const beforeSyntheticCloseCount = audioOutputSyntheticCloseCounts.get(manager) || 0;
    const beforeResumeCount = audioOutputResumeCounts.get(manager) || 0;
    const beforeInitCount = audioOutputInitCounts.get(manager) || 0;
    const beforeCrashCount = audioOutputCrashCounts.get(manager) || 0;
    const beforeBackOffCount = audioOutputBackOffCounts.get(manager) || 0;
    const beforeReportCount = audioOutputReportCounts.get(manager) || 0;
    const beforeResumeContextCount = audioOutputResumeContextCounts.get(manager) || 0;
    const beforeResumeAudioContextCount = audioOutputResumeAudioContextCounts.get(manager) || 0;
    const otherCoreLifecycleChanged = () =>
        (audioOutputResumeCounts.get(manager) || 0) !== beforeResumeCount ||
        (audioOutputInitCounts.get(manager) || 0) !== beforeInitCount ||
        (audioOutputCrashCounts.get(manager) || 0) !== beforeCrashCount ||
        (audioOutputBackOffCounts.get(manager) || 0) !== beforeBackOffCount;
    const coreLifecycleChanged = () =>
        (audioOutputCloseCounts.get(manager) || 0) !== beforeCloseCount || otherCoreLifecycleChanged();
    const lifecycleChanged = () =>
        coreLifecycleChanged() ||
        (methodName === "reportFailure" && (audioOutputReportCounts.get(manager) || 0) !== beforeReportCount) ||
        (methodName === "resumeContext" &&
            (audioOutputResumeContextCounts.get(manager) || 0) !== beforeResumeContextCount) ||
        (methodName === "_resumeAudioContext" &&
            (audioOutputResumeAudioContextCounts.get(manager) || 0) !== beforeResumeAudioContextCount);
    const otherLifecycleChanged = () => (methodName === "close" ? otherCoreLifecycleChanged() : lifecycleChanged());
    const delegatedToPrototype = () => {
        if (methodName === "close") {
            return (
                (audioOutputCloseCounts.get(manager) || 0) - beforeCloseCount >
                (audioOutputSyntheticCloseCounts.get(manager) || 0) - beforeSyntheticCloseCount
            );
        }
        if (methodName === "resumeContext") {
            return (audioOutputResumeContextCounts.get(manager) || 0) !== beforeResumeContextCount;
        }
        if (methodName === "_resumeAudioContext") {
            return (audioOutputResumeAudioContextCounts.get(manager) || 0) !== beforeResumeAudioContextCount;
        }
        if (methodName === "reportFailure") {
            return (audioOutputReportCounts.get(manager) || 0) !== beforeReportCount;
        }
        if (methodName === "backOff") {
            return (audioOutputBackOffCounts.get(manager) || 0) !== beforeBackOffCount;
        }
        return false;
    };
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (manager[methodName]);
        if (lifecycleChanged() || (shouldRun && !shouldRun())) return false;
        if (typeof method !== "function") {
            throw new TypeError(`${methodName} is not a function`);
        }
        called = method;
        /** @type {(...a: any[]) => any} */ (method).apply(manager, args);
        if (methodName === "close") {
            if (delegatedToPrototype() && !otherCoreLifecycleChanged()) {
                return true;
            }
            if (otherCoreLifecycleChanged()) {
                return false;
            }
            if (shouldRun && ((audioOutputCloseCounts.get(manager) || 0) !== beforeCloseCount || !shouldRun())) {
                return false;
            }
            if ((audioOutputCloseCounts.get(manager) || 0) === beforeCloseCount) {
                audioOutputCloseCounts.set(manager, beforeCloseCount + 1);
                audioOutputSyntheticCloseCounts.set(
                    manager,
                    (audioOutputSyntheticCloseCounts.get(manager) || 0) + 1
                );
            }
            return true;
        }
        if (delegatedToPrototype()) {
            return true;
        }
        if (lifecycleChanged()) {
            return false;
        }
        return true;
    } catch {
        if (
            !otherLifecycleChanged() &&
            (!shouldRun || shouldRun()) &&
            !delegatedToPrototype() &&
            called !== fallback &&
            typeof fallback === "function"
        ) {
            try {
                fallback.apply(manager, args);
                return methodName === "close" ? !otherCoreLifecycleChanged() : true;
            } catch {
                // Best effort; never let audio output cleanup or resume throw.
            }
            return false;
        }
        return (
            methodName === "close" &&
            called !== null &&
            delegatedToPrototype() &&
            (audioOutputCloseCounts.get(manager) || 0) === beforeCloseCount + 1 &&
            !otherCoreLifecycleChanged()
        );
    }
}

/**
 * Runs a LiveAudioOutputManager cleanup or recovery helper in isolation,
 * falling back to the prototype method if the property getter throws, is not a
 * function, or throws during execution (without double-running when the
 * prototype itself ran). Aborts before invoking the method or prototype
 * fallback if a re-entrant lifecycle call changes ownership.
 * @param {LiveAudioOutputManager} manager
 * @param {"close" | "resumeContext" | "_resumeAudioContext" | "reportFailure" | "backOff"} methodName
 * @param {...any} args
 * @returns {boolean}
 */
function runAudioOutputMethod(manager, methodName, ...args) {
    return runAudioOutputMethodIf(manager, methodName, null, ...args);
}

/**
 * Runs LiveAudioOutputManager.backOff(failed) for an initialization failure
 * owned by _initializeAudioContext(), recording a self-backoff when the
 * prototype ran once without being superseded so callers can distinguish
 * _initializeAudioContext()'s own failure backoff from an external backOff().
 * @param {LiveAudioOutputManager} manager
 * @param {(() => boolean) | null} shouldRun
 * @param {Promise<AudioWorkletNode>} failed
 * @returns {boolean} True when prototype.backOff incremented audioOutputBackOffCounts by 1.
 */
function runAudioOutputSelfBackOff(manager, shouldRun, failed) {
    const beforeBackOffCount = audioOutputBackOffCounts.get(manager) || 0;
    const ran = runAudioOutputMethodIf(manager, "backOff", shouldRun, failed);
    if (ran && (audioOutputBackOffCounts.get(manager) || 0) === beforeBackOffCount + 1) {
        audioOutputSelfBackOffCounts.set(manager, (audioOutputSelfBackOffCounts.get(manager) || 0) + 1);
        return true;
    }
    return false;
}

/**
 * Tracks the active ownership predicate while runAudioOutputCloseContext()
 * invokes `_closeAudioContext()` so the prototype method can suppress stale
 * close error logs without adding extra arguments to user overrides.
 * @type {WeakMap<object, (() => boolean) | null>}
 */
const audioOutputActiveCloseOwnership = new WeakMap();

/**
 * Runs LiveAudioOutputManager._closeAudioContext(audioContext) in isolation,
 * falling back to closeAudioContext() if the property getter throws, is not a
 * function, or an override throws without having delegated to
 * LiveAudioOutputManager.prototype._closeAudioContext for `audioContext`.
 * @param {LiveAudioOutputManager} manager
 * @param {AudioContext | null} audioContext
 * @param {(() => boolean) | null} [shouldRun]
 * @param {(() => boolean) | null} [isStillOwned]
 */
function runAudioOutputCloseContext(manager, audioContext, shouldRun = null, isStillOwned = null) {
    if (shouldRun && !shouldRun()) return;
    const fallback = LiveAudioOutputManager.prototype._closeAudioContext;
    const trackContext = isWeakKey(audioContext);
    const beforeContextCount = trackContext ? audioOutputContextCloseCounts.get(audioContext) || 0 : 0;
    const beforeManagerCount = audioOutputCloseContextCalls.get(manager) || 0;
    const delegatedForContext = () =>
        trackContext
            ? (audioOutputContextCloseCounts.get(audioContext) || 0) !== beforeContextCount
            : (audioOutputCloseContextCalls.get(manager) || 0) !== beforeManagerCount;
    const trackManager = isWeakKey(manager);
    const hadPreviousOwnership = trackManager && audioOutputActiveCloseOwnership.has(manager);
    const previousOwnership = hadPreviousOwnership ? audioOutputActiveCloseOwnership.get(manager) || null : null;
    let owned = isOwnedForLog(isStillOwned);
    const checkOwned = isStillOwned
        ? () => {
              if (owned && !isOwnedForLog(isStillOwned)) {
                  owned = false;
              }
              return owned;
          }
        : null;
    if (trackManager) {
        audioOutputActiveCloseOwnership.set(manager, checkOwned);
    }
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (manager._closeAudioContext);
        if (checkOwned) checkOwned();
        if (delegatedForContext() || (shouldRun && !shouldRun())) return;
        if (typeof method !== "function") {
            throw new TypeError("_closeAudioContext is not a function");
        }
        called = method;
        method.call(manager, audioContext);
    } catch {
        if (checkOwned) checkOwned();
        if (called !== fallback && !delegatedForContext() && (!shouldRun || shouldRun())) {
            closeAudioContext(audioContext, "Error closing audio output context:", checkOwned);
        }
    } finally {
        if (trackManager) {
            if (hadPreviousOwnership) {
                audioOutputActiveCloseOwnership.set(manager, previousOwnership);
            } else {
                audioOutputActiveCloseOwnership.delete(manager);
            }
        }
    }
}

class LiveAudioOutputManager {
    constructor() {
        this.audioContext = null;
        this.workletNode = null;
        /** @type {Promise<AudioWorkletNode> | null} */
        this.ready = null; // Resolves to workletNode; see initializeAudioContext().
        this.generation = 0; // Invalidates an in-flight addModule() when resume() restarts it.
        // After a failed start: the rejection returned until retryAt (a
        // performance.now() time), and the current wait between retries.
        /** @type {Promise<AudioWorkletNode> | null} */
        this.failed = null;
        this.retryAt = 0;
        this.retryDelayMs = 0;
        // The wait after the worklet crashes, doubling per crash until the
        // next Connect or a crash long after the last start; see
        // processorFailed(). startedAt is the performance.now() time the current
        // worklet node was created.
        this.crashDelayMs = 0;
        this.startedAt = 0;
        this.crashReported = false;
        // Called with a message for the user the first time after a Connect
        // that the player crashes or a chunk is dropped because it couldn't
        // start; see reportFailure().
        /** @type {(message: string) => void} */
        this.onPlayerError = () => {};
    }

    /**
     * Queues a chunk of base64 16-bit little-endian 24 kHz PCM for playback.
     * Chunks play in the order this is called.
     */
    playAudioChunk(base64AudioChunk) {
        if (typeof base64AudioChunk !== "string") return;
        const trimmedChunk = base64AudioChunk.trim();
        if (!trimmedChunk) return;
        const readExternalCloseCount = () =>
            (audioOutputCloseCounts.get(this) || 0) - (audioOutputSelfCloseCounts.get(this) || 0);
        const readExternalBackOffCount = () =>
            (audioOutputBackOffCounts.get(this) || 0) - (audioOutputSelfBackOffCounts.get(this) || 0);
        const externalCloseBefore = readExternalCloseCount();
        const externalBackOffBefore = readExternalBackOffCount();
        const selfCloseBefore = audioOutputSelfCloseCounts.get(this) || 0;
        const selfBackOffBefore = audioOutputSelfBackOffCounts.get(this) || 0;
        const resumeBefore = audioOutputResumeCounts.get(this) || 0;
        const crashBefore = audioOutputCrashCounts.get(this) || 0;
        const initBeforeEntry = audioOutputInitCounts.get(this) || 0;
        const isEntryDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let entrySupersededByGeneration = false;
        const isEntryGenerationSuperseded = () => {
            if (isEntryDataGenerationChanged()) {
                entrySupersededByGeneration = true;
            }
            return entrySupersededByGeneration;
        };
        let isDataGenerationChanged = () => false;
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        /** @type {number | null} */
        let closeBaseline = null;
        /** @type {number | null} */
        let initBaseline = null;
        const isPlaybackSuperseded = () =>
            readExternalCloseCount() !== externalCloseBefore ||
            readExternalBackOffCount() !== externalBackOffBefore ||
            (audioOutputCrashCounts.get(this) || 0) !== crashBefore ||
            (closeBaseline !== null && (audioOutputCloseCounts.get(this) || 0) !== closeBaseline) ||
            (initBaseline !== null && (audioOutputInitCounts.get(this) || 0) !== initBaseline) ||
            isGenerationSuperseded();
        const isFailureSuperseded = () =>
            isPlaybackSuperseded() || (audioOutputResumeCounts.get(this) || 0) !== resumeBefore;
        const isPreInitSuperseded = () =>
            isFailureSuperseded() ||
            (audioOutputInitCounts.get(this) || 0) !== initBeforeEntry ||
            isEntryGenerationSuperseded();
        let float32Data;
        try {
            const arrayBuffer =
                LiveAudioOutputManager.base64ToArrayBuffer(trimmedChunk);
            if (isPreInitSuperseded()) return;
            if (arrayBuffer.byteLength === 0) return;
            float32Data = LiveAudioOutputManager.convertPCM16LEToFloat32(arrayBuffer);
            if (isPreInitSuperseded()) return;
        } catch (error) {
            if (!isPreInitSuperseded()) {
                errorMediaQuietly("Error decoding audio chunk:", error);
            }
            return;
        }
        if (float32Data.length === 0) return;
        /**
         * @param {unknown} targetReady
         * @param {unknown} [targetThenFn]
         * @param {boolean} [alreadyReadThen=false]
         * @param {(() => boolean) | null} [isSupersededCheck=null]
         */
        const suppressReadyRejection = (
            targetReady,
            targetThenFn,
            alreadyReadThen = false,
            isSupersededCheck = null
        ) => {
            if (!targetReady || (typeof targetReady !== "object" && typeof targetReady !== "function")) return;
            let superseded = false;
            const checkSuperseded = () => {
                if (superseded) return true;
                if (!isSupersededCheck) return false;
                try {
                    if (isSupersededCheck()) {
                        superseded = true;
                        return true;
                    }
                    return false;
                } catch {
                    superseded = true;
                    return true;
                }
            };
            const supersededBeforeNative = checkSuperseded();
            if (suppressNativePromiseRejection(targetReady, checkSuperseded)) return;
            try {
                if (supersededBeforeNative || checkSuperseded()) return;
                const fn = alreadyReadThen
                    ? targetThenFn
                    : typeof targetThenFn === "function"
                      ? targetThenFn
                      : /** @type {{ then?: unknown }} */ (targetReady).then;
                if (checkSuperseded()) return;
                if (typeof fn === "function") {
                    const chainedReady = fn.call(
                        targetReady,
                        () => {},
                        () => {}
                    );
                    checkSuperseded();
                    if (chainedReady !== targetReady) {
                        suppressNativePromiseRejection(chainedReady, checkSuperseded);
                    }
                }
            } catch {
                // Best effort; suppress unhandled rejection on ready.
            }
        };
        /** @type {Promise<AudioWorkletNode> | null} */
        let ready = null;
        /** @type {unknown} */
        let thenFn = null;
        let thenRead = false;
        let thenInvoked = false;
        let thenReturned = false;
        let isNativeReadyThen = false;
        let readySuppressed = false;
        /** @type {unknown} */
        let chained = null;
        let initCalled = false;
        let audioContext;
        let generation;
        try {
            const initializeAudioContext = this._initializeAudioContext;
            if (isPreInitSuperseded()) {
                return;
            }
            initCalled = true;
            const init = initializeAudioContext.call(this);
            const didSelfTransition =
                (audioOutputSelfCloseCounts.get(this) || 0) !== selfCloseBefore ||
                (audioOutputSelfBackOffCounts.get(this) || 0) !== selfBackOffBefore;
            isDataGenerationChanged = didSelfTransition
                ? createOwnDataChangeChecker(this, "generation")
                : isEntryDataGenerationChanged;
            if (isFailureSuperseded()) {
                try {
                    suppressNativePromiseRejection(init ? init.ready : null);
                } catch {
                    // Best effort; init.ready may throw after supersession.
                }
                return;
            }
            closeBaseline = audioOutputCloseCounts.get(this) || 0;
            initBaseline = audioOutputInitCounts.get(this) || 0;
            ready = init ? init.ready : null;
            if (ready && supersededAudioOutputPromises.has(ready)) {
                suppressNativePromiseRejection(ready);
                return;
            }
            if (isFailureSuperseded()) {
                suppressNativePromiseRejection(ready);
                return;
            }
            audioContext = init ? init.audioContext : null;
            if (isFailureSuperseded()) {
                suppressNativePromiseRejection(ready);
                return;
            }
            if (!ready || (typeof ready !== "object" && typeof ready !== "function")) {
                throw new TypeError("Audio player initialization did not return a ready promise");
            }
            thenFn = /** @type {{ then?: unknown }} */ (/** @type {unknown} */ (ready)).then;
            thenRead = true;
            if (isFailureSuperseded()) {
                suppressNativePromiseRejection(ready);
                return;
            }
            generation = this.generation;
            if (isFailureSuperseded()) {
                suppressNativePromiseRejection(ready);
                return;
            }
            const hadOwnDataGeneration = hasOwnDataProperty(this, "generation");
            isDataGenerationChanged = () =>
                isOwnDataFieldChanged(this, "generation", generation, hadOwnDataGeneration);
            /** @param {AudioWorkletNode} workletNode */
            const onReadyFulfilled = (workletNode) => {
                /** @type {string | null} */
                let contextState = null;
                const isStalePlayback = () => {
                    if (
                        isPlaybackSuperseded() ||
                        (ready && supersededAudioOutputPromises.has(ready)) ||
                        !isSameMediaGeneration(this.generation, generation) ||
                        isPlaybackSuperseded() ||
                        (ready && supersededAudioOutputPromises.has(ready))
                    ) {
                        return true;
                    }
                    contextState = readAudioContextState(audioContext);
                    return (
                        contextState === "closed" ||
                        isPlaybackSuperseded() ||
                        (ready && supersededAudioOutputPromises.has(ready))
                    );
                };
                if (isStalePlayback()) return;
                const port = workletNode.port;
                if (isStalePlayback()) return;
                const postMessage =
                    /** @type {(message: Float32Array | string, transfer?: ArrayBufferLike[]) => void} */ (
                        /** @type {unknown} */ (port.postMessage)
                    );
                if (isStalePlayback()) return;
                const isContextSuspended = () => contextState === "suspended" || contextState === "interrupted";
                if (isContextSuspended()) {
                    const canTrack = isWeakKey(workletNode);
                    const queuedSamples = canTrack ? audioOutputSuspendedSamples.get(workletNode) || 0 : 0;
                    const boundedLength = Math.min(float32Data.length, MAX_SUSPENDED_AUDIO_SAMPLES);
                    if (queuedSamples > 0 && queuedSamples + boundedLength > MAX_SUSPENDED_AUDIO_SAMPLES) {
                        postMessage.call(port, "clear");
                        if (canTrack) {
                            audioOutputSuspendedSamples.delete(workletNode);
                        }
                        if (isStalePlayback()) return;
                    }
                    const stillSuspended = isContextSuspended();
                    const chunkToPost =
                        stillSuspended && float32Data.length > MAX_SUSPENDED_AUDIO_SAMPLES
                            ? float32Data.slice(float32Data.length - MAX_SUSPENDED_AUDIO_SAMPLES)
                            : float32Data;
                    // Capture length before postMessage transfers and detaches chunkToPost.buffer.
                    const chunkLength = chunkToPost.length;
                    postMessage.call(port, chunkToPost, [chunkToPost.buffer]);
                    if (canTrack && !isPlaybackSuperseded()) {
                        if (stillSuspended) {
                            const baseQueued = audioOutputSuspendedSamples.get(workletNode) || 0;
                            audioOutputSuspendedSamples.set(workletNode, baseQueued + chunkLength);
                        } else {
                            audioOutputSuspendedSamples.delete(workletNode);
                        }
                    }
                    return;
                }
                if (isWeakKey(workletNode)) {
                    audioOutputSuspendedSamples.delete(workletNode);
                }
                postMessage.call(port, float32Data, [float32Data.buffer]);
            };
            // Logged once per attempt by initializeAudioContext(); the
            // chunk is dropped. Reported here rather than there because
            // WebRTC sessions also start this player (on Connect) but
            // get their audio from the peer connection.
            const onReadyRejected = () => {
                const isReportStillOwned = () => {
                    if (isFailureSuperseded() || (ready && supersededAudioOutputPromises.has(ready))) {
                        return false;
                    }
                    let currentGeneration;
                    try {
                        currentGeneration = this.generation;
                    } catch {
                        return false;
                    }
                    return !isFailureSuperseded() && isSameMediaGeneration(currentGeneration, generation);
                };
                runAudioOutputMethodIf(this, "reportFailure", isReportStillOwned);
            };
            thenInvoked = true;
            isNativeReadyThen =
                typeof thenFn === "function" &&
                (thenFn === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(ready, thenFn));
            if (isNativeReadyThen) {
                /** @type {unknown} */
                let attachError;
                let hasAttachError = false;
                const attached = attachMediaNativePromiseHandlers(ready, onReadyFulfilled, onReadyRejected, {
                    suppressChained: false,
                    shouldRetry: () => !isFailureSuperseded(),
                    onAfterAttach: isFailureSuperseded,
                    onChained: (value) => {
                        chained = value;
                    },
                    onError: (error) => {
                        hasAttachError = true;
                        attachError = error;
                    },
                });
                if (attached) {
                    thenReturned = true;
                } else {
                    if (isFailureSuperseded()) {
                        readySuppressed = true;
                        suppressNativePromiseRejection(ready);
                        return;
                    }
                    throw hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers");
                }
            } else if (typeof thenFn === "function") {
                chained = thenFn.call(ready, onReadyFulfilled, onReadyRejected);
                thenReturned = true;
                isFailureSuperseded();
                suppressNativePromiseRejection(ready, isFailureSuperseded);
            } else {
                /** @type {unknown} */
                let attachError;
                const attached = attachMediaNativePromiseHandlers(ready, onReadyFulfilled, onReadyRejected, {
                    suppressChained: false,
                    shouldRetry: () => !isFailureSuperseded(),
                    onAfterAttach: isFailureSuperseded,
                    onChained: (value) => {
                        chained = value;
                    },
                    onError: (error) => {
                        attachError = error;
                    },
                });
                if (attached) {
                    thenReturned = true;
                } else {
                    let isTypeError = false;
                    if (!isFailureSuperseded()) {
                        try {
                            isTypeError =
                                Boolean(attachError) &&
                                (typeof attachError === "object" || typeof attachError === "function") &&
                                attachError instanceof TypeError;
                        } catch {
                            // Proxy with throwing getPrototypeOf trap.
                        }
                    }
                    if (isTypeError && !isFailureSuperseded()) {
                        readySuppressed = true;
                        if (!suppressNativePromiseRejection(ready, isFailureSuperseded)) {
                            throw new TypeError("Audio player ready value is not thenable", { cause: attachError });
                        }
                    }
                    throw attachError;
                }
            }
            if (isFailureSuperseded()) {
                if (chained !== ready) {
                    suppressNativePromiseRejection(chained);
                }
                return;
            }
            if (chained && chained !== ready && (typeof chained === "object" || typeof chained === "function")) {
                const catchFn = /** @type {{ catch?: unknown }} */ (chained).catch;
                if (isFailureSuperseded()) {
                    if (chained !== ready) {
                        suppressNativePromiseRejection(chained);
                    }
                    return;
                }
                /** @param {unknown} error */
                const logChunkError = (error) => {
                    if (isPlaybackSuperseded() || (ready && supersededAudioOutputPromises.has(ready))) {
                        return;
                    }
                    let currentGeneration = generation;
                    try {
                        currentGeneration = this.generation;
                    } catch {
                        // Unreadable generation; fall back to WeakMap ownership checks below.
                    }
                    if (
                        isPlaybackSuperseded() ||
                        !isSameMediaGeneration(currentGeneration, generation) ||
                        readAudioContextState(audioContext) === "closed" ||
                        isPlaybackSuperseded()
                    ) {
                        return;
                    }
                    errorMediaQuietly("Error playing audio chunk:", error);
                };
                if (hasUnmodifiedNativeMediaPromiseCatch(chained, catchFn)) {
                    /** @type {unknown} */
                    let attachError;
                    let hasAttachError = false;
                    /** @type {unknown} */
                    let catchResult = null;
                    const attached = attachMediaNativePromiseHandlers(chained, () => {}, logChunkError, {
                        suppressChained: false,
                        shouldRetry: () => !isFailureSuperseded(),
                        onAfterAttach: isFailureSuperseded,
                        onChained: (value) => {
                            catchResult = value;
                        },
                        onError: (error) => {
                            hasAttachError = true;
                            attachError = error;
                        },
                    });
                    if (attached) {
                        isFailureSuperseded();
                        if (catchResult !== chained && catchResult !== ready) {
                            suppressNativePromiseRejection(catchResult, isFailureSuperseded);
                        }
                    } else {
                        if (isFailureSuperseded()) {
                            if (chained !== ready) {
                                suppressNativePromiseRejection(chained);
                            }
                            return;
                        }
                        throw hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers");
                    }
                } else if (typeof catchFn === "function") {
                    const catchResult = catchFn.call(chained, logChunkError);
                    isFailureSuperseded();
                    if (chained !== ready) {
                        suppressNativePromiseRejection(chained, isFailureSuperseded);
                    }
                    isFailureSuperseded();
                    if (catchResult !== chained && catchResult !== ready) {
                        suppressNativePromiseRejection(catchResult, isFailureSuperseded);
                    }
                } else {
                    /** @type {unknown} */
                    let catchResult = null;
                    const attached = attachMediaNativePromiseHandlers(chained, () => {}, logChunkError, {
                        suppressChained: false,
                        shouldRetry: () => !isFailureSuperseded(),
                        onAfterAttach: isFailureSuperseded,
                        onChained: (value) => {
                            catchResult = value;
                        },
                    });
                    isFailureSuperseded();
                    if (attached) {
                        if (catchResult !== chained && catchResult !== ready) {
                            suppressNativePromiseRejection(catchResult, isFailureSuperseded);
                        }
                    } else if (chained !== ready) {
                        // Non-Promise value or hostile constructor: fall back to no-op suppression.
                        suppressNativePromiseRejection(chained, isFailureSuperseded);
                    }
                }
            }
        } catch (error) {
            let catchSuperseded = false;
            const isCatchSuperseded = () => {
                if (catchSuperseded) return true;
                if (
                    isFailureSuperseded() ||
                    (!initCalled &&
                        ((audioOutputInitCounts.get(this) || 0) !== initBeforeEntry ||
                            isEntryGenerationSuperseded())) ||
                    (initCalled &&
                        (audioOutputSelfCloseCounts.get(this) || 0) === selfCloseBefore &&
                        (audioOutputSelfBackOffCounts.get(this) || 0) === selfBackOffBefore &&
                        isEntryGenerationSuperseded())
                ) {
                    catchSuperseded = true;
                    return true;
                }
                return false;
            };
            const supersededBeforeSuppress = isCatchSuperseded();
            if (!thenInvoked) {
                if (supersededBeforeSuppress) {
                    suppressNativePromiseRejection(ready);
                } else {
                    suppressReadyRejection(ready, thenFn, thenRead, isCatchSuperseded);
                }
            } else {
                if (!readySuppressed && (!thenReturned || (typeof thenFn === "function" && !isNativeReadyThen))) {
                    suppressNativePromiseRejection(ready, isCatchSuperseded);
                }
                isCatchSuperseded();
                if (chained !== ready) {
                    suppressNativePromiseRejection(chained, isCatchSuperseded);
                }
            }
            if (!supersededBeforeSuppress && !isCatchSuperseded()) {
                const initBeforeLog = audioOutputInitCounts.get(this) || 0;
                const isLogDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
                errorMediaQuietly("Error playing audio chunk:", error);
                if (
                    !isCatchSuperseded() &&
                    !isLogDataGenerationChanged() &&
                    (audioOutputInitCounts.get(this) || 0) === initBeforeLog
                ) {
                    runAudioOutputMethodIf(
                        this,
                        "reportFailure",
                        () =>
                            !isCatchSuperseded() &&
                            !isLogDataGenerationChanged() &&
                            (audioOutputInitCounts.get(this) || 0) === initBeforeLog
                    );
                }
            }
            return;
        }
        if (isFailureSuperseded()) return;
        runAudioOutputMethodIf(this, "_resumeAudioContext", () => !isFailureSuperseded(), audioContext);
    }

    /** Drops audio that hasn't played yet, e.g. when the model is interrupted. */
    clear() {
        // Through the same promise as playAudioChunk(), so chunks queued
        // before this call are posted (and dropped) before the clear.
        const closeCount = audioOutputCloseCounts.get(this) || 0;
        const resumeCount = audioOutputResumeCounts.get(this) || 0;
        const initCount = audioOutputInitCounts.get(this) || 0;
        const crashCount = audioOutputCrashCounts.get(this) || 0;
        const backOffCount = audioOutputBackOffCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCount ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            isGenerationSuperseded();
        const ready = readAudioOutputReady(this);
        if (isSuperseded()) {
            suppressNativePromiseRejection(ready);
            return;
        }
        if (!ready || (typeof ready !== "object" && typeof ready !== "function")) return;
        const isReadySuperseded = () => isSuperseded() || supersededAudioOutputPromises.has(ready);
        if (isReadySuperseded()) {
            suppressNativePromiseRejection(ready);
            return;
        }
        let then;
        try {
            then = /** @type {{ then?: unknown }} */ (/** @type {unknown} */ (ready)).then;
        } catch {
            suppressNativePromiseRejection(ready);
            return;
        }
        if (isReadySuperseded()) {
            suppressNativePromiseRejection(ready);
            return;
        }
        const audioContext = readTeardownField(() => this.audioContext);
        if (isReadySuperseded() || readAudioContextState(audioContext) === "closed" || isReadySuperseded()) {
            suppressNativePromiseRejection(ready);
            return;
        }
        let generation;
        try {
            generation = this.generation;
        } catch {
            suppressNativePromiseRejection(ready);
            return;
        }
        if (isReadySuperseded()) {
            suppressNativePromiseRejection(ready);
            return;
        }
        const hadOwnDataGeneration = hasOwnDataProperty(this, "generation");
        isDataGenerationChanged = () =>
            isOwnDataFieldChanged(this, "generation", generation, hadOwnDataGeneration);
        /** @param {AudioWorkletNode | null | undefined} workletNode */
        const onWorkletReady = (workletNode) => {
            const isClearStale = () => {
                if (isReadySuperseded()) return true;
                let currentGeneration;
                try {
                    currentGeneration = this.generation;
                } catch {
                    return true;
                }
                return (
                    isReadySuperseded() ||
                    !isSameMediaGeneration(currentGeneration, generation) ||
                    readAudioContextState(audioContext) === "closed" ||
                    isReadySuperseded()
                );
            };
            if (isClearStale() || !workletNode) return;
            try {
                const port = workletNode.port;
                if (isClearStale() || !port) return;
                const postMessage = /** @type {unknown} */ (port.postMessage);
                if (!isClearStale() && typeof postMessage === "function") {
                    postMessage.call(port, "clear");
                    if (isWeakKey(workletNode)) {
                        audioOutputSuspendedSamples.delete(workletNode);
                    }
                }
            } catch {
                // Best effort; the worklet port may be unavailable or closed.
            }
        };
        const onWorkletRejected = () => {}; // The worklet failed to load; nothing to clear.
        let result;
        try {
            const isNativeThen =
                typeof then === "function" &&
                (then === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(ready, then));
            if (typeof then === "function" && !isNativeThen) {
                result = then.call(ready, onWorkletReady, onWorkletRejected);
                isReadySuperseded();
                suppressNativePromiseRejection(ready, isReadySuperseded);
                if (result !== ready) {
                    suppressPromiseRejection(result, () => !isReadySuperseded());
                }
            } else if (
                attachMediaNativePromiseHandlers(ready, onWorkletReady, onWorkletRejected, {
                    suppressChained: false,
                    shouldRetry: () => !isReadySuperseded(),
                    onAfterAttach: isReadySuperseded,
                    onChained: (chained) => {
                        result = chained;
                    },
                })
            ) {
                if (result !== ready) {
                    suppressPromiseRejection(result, () => !isReadySuperseded());
                }
            } else {
                suppressNativePromiseRejection(ready, isReadySuperseded);
            }
        } catch {
            // Best effort; ignore throwing thenables or non-Promise receivers during clear.
            isReadySuperseded();
            suppressNativePromiseRejection(ready, isReadySuperseded);
            if (result !== ready) {
                isReadySuperseded();
                suppressNativePromiseRejection(result, isReadySuperseded);
            }
        }
    }

    /**
     * Stops playback and closes the audio context so the browser can release
     * the output device between sessions. Also invalidates any in-flight
     * worklet load or queued chunks so they can't start or report errors after
     * Disconnect.
     * @param {AudioContext | null} [cachedAudioContext] - Already-read this.audioContext, if available.
     * @param {AudioWorkletNode | null} [cachedWorkletNode] - Already-read this.workletNode, if available.
     * @param {Promise<AudioWorkletNode> | null} [cachedReady] - Already-read this.ready, if available.
     */
    close(cachedAudioContext, cachedWorkletNode, cachedReady) {
        const closeCount = (audioOutputCloseCounts.get(this) || 0) + 1;
        audioOutputCloseCounts.set(this, closeCount);
        const resumeCount = audioOutputResumeCounts.get(this) || 0;
        const initCount = audioOutputInitCounts.get(this) || 0;
        const crashCount = audioOutputCrashCounts.get(this) || 0;
        const backOffCount = audioOutputBackOffCounts.get(this) || 0;
        const reportCount = audioOutputReportCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCount ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            (audioOutputReportCounts.get(this) || 0) !== reportCount ||
            isGenerationSuperseded();
        const hasCachedAudioContext = arguments.length >= 1 && cachedAudioContext !== undefined;
        const hasCachedWorkletNode = arguments.length >= 2 && cachedWorkletNode !== undefined;
        const hasCachedReady = arguments.length >= 3 && cachedReady !== undefined;
        /** @type {AudioWorkletNode | null} */
        let workletNode = hasCachedWorkletNode ? cachedWorkletNode || null : null;
        /** @type {AudioContext | null} */
        let audioContext = hasCachedAudioContext ? cachedAudioContext || null : null;
        /** @type {Promise<AudioWorkletNode> | null} */
        let passedReady = hasCachedReady ? cachedReady || null : null;
        const closeRecord = {
            audioContext,
            closed: false,
            workletNode,
            nodeReleased: false,
        };
        registerAudioOutputInit(this, closeRecord);
        try {
            bumpMediaGeneration(this, "generation", () => !isSuperseded());
            isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
            if (!hasCachedWorkletNode && !isSuperseded()) {
                const readWorklet = readTeardownField(() => this.workletNode);
                if (!isSuperseded()) {
                    workletNode = readWorklet;
                    closeRecord.workletNode = workletNode;
                }
            }
            if (!hasCachedAudioContext && !isSuperseded()) {
                const readContext = readTeardownField(() => this.audioContext);
                if (!isSuperseded()) {
                    audioContext = readContext;
                    closeRecord.audioContext = audioContext;
                }
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.workletNode = null;
                });
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.audioContext = null;
                });
            }
            if (!isSuperseded()) {
                if (
                    !hasCachedReady &&
                    (!isWeakKey(this) || (!audioOutputLastReady.has(this) && !readingAudioOutputReady.has(this)))
                ) {
                    let hasOwnDataReady = false;
                    try {
                        const readyDesc = Object.getOwnPropertyDescriptor(this, "ready");
                        hasOwnDataReady = Boolean(readyDesc && "value" in readyDesc);
                    } catch {
                        // Proxy with throwing getOwnPropertyDescriptor trap; fall through to guarded read.
                    }
                    if (!isSuperseded() && !hasOwnDataReady) {
                        passedReady = readAudioOutputReady(this) || null;
                    }
                }
                if (!isSuperseded()) {
                    markAudioOutputReadySuperseded(this, passedReady, () => !isSuperseded());
                    if (!isSuperseded()) {
                        writeTeardownField(() => {
                            this.ready = null;
                        });
                    }
                }
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.failed = null;
                });
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.retryAt = 0;
                });
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.retryDelayMs = 0;
                });
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.crashDelayMs = 0;
                });
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.startedAt = 0;
                });
            }
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.crashReported = false;
                });
                isGenerationSuperseded();
            }
            const shouldReleaseWorklet =
                Boolean(workletNode) && !closeRecord.nodeReleased && !isAudioOutputWorkletReleased(this, workletNode);
            if (shouldReleaseWorklet) {
                closeRecord.nodeReleased = true;
                markAudioOutputWorkletReleased(this, workletNode);
                if (isWeakKey(workletNode)) {
                    audioOutputSuspendedSamples.delete(workletNode);
                }
            }
            if (shouldReleaseWorklet && workletNode) {
                try {
                    workletNode.onprocessorerror = null;
                    isGenerationSuperseded();
                } catch (error) {
                    if (!isSuperseded()) {
                        errorMediaQuietly("Error clearing audio output error handler:", error);
                    }
                }
                if (audioContext) {
                    const contextState = readAudioContextState(audioContext);
                    isGenerationSuperseded();
                    if (contextState !== "closed") {
                        try {
                            const port = workletNode.port;
                            isGenerationSuperseded();
                            const postMessage = port ? /** @type {unknown} */ (port.postMessage) : null;
                            isGenerationSuperseded();
                            if (typeof postMessage === "function") {
                                postMessage.call(port, "clear");
                                isGenerationSuperseded();
                            }
                        } catch {
                            isGenerationSuperseded();
                            // Best effort; the context is closing below.
                        }
                    }
                }
                try {
                    const disconnect = /** @type {unknown} */ (workletNode.disconnect);
                    isGenerationSuperseded();
                    if (typeof disconnect === "function") {
                        disconnect.call(workletNode);
                    }
                } catch (error) {
                    if (!isSuperseded()) {
                        errorMediaQuietly("Error disconnecting audio output node:", error);
                    }
                }
            }
            const shouldCloseContext = audioContext
                ? !closeRecord.closed && !isAudioOutputContextClosed(this, audioContext)
                : !isSuperseded();
            if (shouldCloseContext) {
                if (audioContext) {
                    closeRecord.closed = true;
                    markAudioOutputContextClosed(this, audioContext);
                }
                runAudioOutputCloseContext(
                    this,
                    audioContext,
                    audioContext ? null : () => !isSuperseded(),
                    () => !isSuperseded()
                );
            }
        } finally {
            unregisterAudioOutputInit(this, closeRecord);
        }
    }

    /** @param {AudioContext | null} audioContext */
    _closeAudioContext(audioContext) {
        const trackSelf = isWeakKey(this);
        const callerOwnership = trackSelf ? audioOutputActiveCloseOwnership.get(this) || null : null;
        const closeCount = trackSelf ? audioOutputCloseCounts.get(this) || 0 : 0;
        const resumeCount = trackSelf ? audioOutputResumeCounts.get(this) || 0 : 0;
        const initCount = trackSelf ? audioOutputInitCounts.get(this) || 0 : 0;
        const crashCount = trackSelf ? audioOutputCrashCounts.get(this) || 0 : 0;
        const readExternalBackOffCount = () =>
            (audioOutputBackOffCounts.get(this) || 0) - (audioOutputSelfBackOffCounts.get(this) || 0);
        const externalBackOffCount = trackSelf ? readExternalBackOffCount() : 0;
        const isDataGenerationChanged = trackSelf ? createOwnDataChangeChecker(this, "generation") : () => false;
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        if (trackSelf) {
            audioOutputCloseContextCalls.set(this, (audioOutputCloseContextCalls.get(this) || 0) + 1);
        }
        if (isWeakKey(audioContext)) {
            audioOutputContextCloseCounts.set(
                audioContext,
                (audioOutputContextCloseCounts.get(audioContext) || 0) + 1
            );
        }
        markAudioOutputContextClosed(this, audioContext);
        const isStillOwned = () =>
            (callerOwnership ? isOwnedForLog(callerOwnership) : true) &&
            (!trackSelf ||
                (!isGenerationSuperseded() &&
                    (audioOutputCloseCounts.get(this) || 0) === closeCount &&
                    (audioOutputResumeCounts.get(this) || 0) === resumeCount &&
                    (audioOutputInitCounts.get(this) || 0) === initCount &&
                    (audioOutputCrashCounts.get(this) || 0) === crashCount &&
                    readExternalBackOffCount() === externalBackOffCount));
        closeAudioContext(audioContext, "Error closing audio output context:", isStillOwned);
    }

    /**
     * Resumes playback if the browser suspended the context. Call from a user
     * gesture (e.g. the Connect click) so autoplay rules allow it.
     */
    resume() {
        const resumeCount = (audioOutputResumeCounts.get(this) || 0) + 1;
        audioOutputResumeCounts.set(this, resumeCount);
        let expectedCloseCount = audioOutputCloseCounts.get(this) || 0;
        const expectedRealCloseCount = readAudioOutputRealCloseCount(this);
        const initCount = audioOutputInitCounts.get(this) || 0;
        const crashCount = audioOutputCrashCounts.get(this) || 0;
        const backOffCount = audioOutputBackOffCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputCloseCounts.get(this) || 0) !== expectedCloseCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCount ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            isGenerationSuperseded();
        const canRunClose = () =>
            (audioOutputResumeCounts.get(this) || 0) === resumeCount &&
            readAudioOutputRealCloseCount(this) === expectedRealCloseCount &&
            (audioOutputInitCounts.get(this) || 0) === initCount &&
            (audioOutputCrashCounts.get(this) || 0) === crashCount &&
            (audioOutputBackOffCounts.get(this) || 0) === backOffCount &&
            !isGenerationSuperseded();
        // A new Connect retries a player that failed to start right away, and
        // abandons an in-flight worklet load or externally closed context from
        // a prior connection so it starts cleanly.
        let audioContext = readTeardownField(() => this.audioContext);
        if (isSuperseded()) return;
        const contextState = readAudioContextState(audioContext);
        if (isSuperseded()) return;
        /** @type {Promise<AudioWorkletNode> | null} */
        let ready = readAudioOutputReady(this) || null;
        if (isSuperseded()) return;
        /** @type {AudioWorkletNode | null} */
        let workletNode = readTeardownField(() => this.workletNode) || null;
        if (isSuperseded()) return;
        if (
            contextState === "closed" ||
            (ready && !workletNode) ||
            (!ready && (audioContext || workletNode))
        ) {
            if (!runAudioOutputMethodIf(this, "close", canRunClose, audioContext, workletNode, ready)) return;
            expectedCloseCount += 1;
            isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
            if (isSuperseded()) return;
            audioContext = null;
            ready = null;
            workletNode = null;
        } else {
            const existingFailed = readTeardownField(() => this.failed);
            if (isSuperseded()) return;
            if (existingFailed) {
                expectedCloseCount += 1;
                audioOutputCloseCounts.set(this, expectedCloseCount);
                bumpMediaGeneration(this, "generation", () => !isSuperseded());
                isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
                if (isSuperseded()) return;
            }
            writeTeardownField(() => {
                this.failed = null;
            });
            if (isSuperseded()) return;
            writeTeardownField(() => {
                this.retryAt = 0;
            });
            if (isSuperseded()) return;
            writeTeardownField(() => {
                this.retryDelayMs = 0;
            });
            if (isSuperseded()) return;
            writeTeardownField(() => {
                this.crashDelayMs = 0;
            });
            if (isSuperseded()) return;
            writeTeardownField(() => {
                this.crashReported = false;
            });
            if (isSuperseded()) return;
        }
        runAudioOutputMethodIf(this, "resumeContext", () => !isSuperseded(), audioContext, ready, workletNode);
    }

    /** @param {AudioContext | null} audioContext */
    _resumeAudioContext(audioContext) {
        const resumeAudioContextCount = (audioOutputResumeAudioContextCounts.get(this) || 0) + 1;
        audioOutputResumeAudioContextCounts.set(this, resumeAudioContextCount);
        const closeCount = audioOutputCloseCounts.get(this) || 0;
        const initCount = audioOutputInitCounts.get(this) || 0;
        const crashCount = audioOutputCrashCounts.get(this) || 0;
        const resumeCount = audioOutputResumeCounts.get(this) || 0;
        const backOffCount = audioOutputBackOffCounts.get(this) || 0;
        const resumeContextCount = audioOutputResumeContextCounts.get(this) || 0;
        const isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        /** @type {PropertyDescriptor | null} */
        let audioContextDescBefore = null;
        try {
            audioContextDescBefore = Object.getOwnPropertyDescriptor(this, "audioContext") || null;
        } catch {
            audioContextDescBefore = null;
        }
        const allowsNullEntryContext = Boolean(
            audioContextDescBefore && "value" in audioContextDescBefore && audioContextDescBefore.value === null
        );
        let audioContextSwapped = false;
        const isAudioContextSwapped = () => {
            if (audioContextSwapped) return true;
            if (!audioContext) return false;
            let swapped;
            try {
                const desc = Object.getOwnPropertyDescriptor(this, "audioContext");
                if (desc && "value" in desc) {
                    if (allowsNullEntryContext && desc.value === null) {
                        return false;
                    }
                    swapped = desc.value !== audioContext;
                } else if (desc && typeof desc.get !== "function") {
                    swapped =
                        !audioContextDescBefore ||
                        "value" in audioContextDescBefore ||
                        typeof audioContextDescBefore.get === "function";
                } else if (
                    desc &&
                    audioContextDescBefore &&
                    typeof desc.get === "function" &&
                    desc.get === audioContextDescBefore.get
                ) {
                    return false;
                } else if (!desc && !audioContextDescBefore) {
                    return false;
                } else {
                    swapped = readTeardownField(() => this.audioContext) !== audioContext;
                }
            } catch {
                swapped = true;
            }
            if (swapped) {
                audioContextSwapped = true;
            }
            return swapped;
        };
        const isSuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            (audioOutputResumeContextCounts.get(this) || 0) !== resumeContextCount ||
            (audioOutputResumeAudioContextCounts.get(this) || 0) !== resumeAudioContextCount ||
            isGenerationSuperseded() ||
            isAudioContextSwapped();
        if (audioContext && !isSuperseded() && readAudioContextState(audioContext) === "suspended" && !isSuperseded()) {
            let warned = false;
            /** @param {unknown} error */
            const warnOnce = (error) => {
                if (warned || isSuperseded()) return;
                warned = true;
                warnMediaQuietly("Could not resume audio playback:", error);
            };
            let result;
            try {
                const resume = audioContext.resume;
                if (!isSuperseded() && typeof resume === "function") {
                    result = /** @type {unknown} */ (resume.call(audioContext));
                }
            } catch (error) {
                warnOnce(error);
                return;
            }
            if (result && (typeof result === "object" || typeof result === "function")) {
                if (isSuperseded()) {
                    suppressNativePromiseRejection(result);
                    return;
                }
                try {
                    const then = /** @type {{then?: unknown}} */ (result).then;
                    if (isSuperseded()) {
                        suppressNativePromiseRejection(result);
                        return;
                    }
                    const isNativeThen =
                        typeof then === "function" &&
                        (then === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(result, then));
                    if (isNativeThen) {
                        /** @type {unknown} */
                        let attachError;
                        let hasAttachError = false;
                        if (
                            !attachMediaNativePromiseHandlers(result, () => {}, warnOnce, {
                                shouldRetry: () => !isSuperseded(),
                                onAfterAttach: () => {
                                    isSuperseded();
                                },
                                onError: (error) => {
                                    hasAttachError = true;
                                    attachError = error;
                                },
                            })
                        ) {
                            const supersededBeforeSuppress = isSuperseded();
                            suppressNativePromiseRejection(result, isSuperseded);
                            if (supersededBeforeSuppress || isSuperseded()) return;
                            warnOnce(hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers"));
                        }
                    } else if (typeof then === "function") {
                        const chained = then.call(result, () => {}, warnOnce);
                        const observeSuperseded = () => {
                            isSuperseded();
                        };
                        observeSuperseded();
                        suppressNativePromiseRejection(result, observeSuperseded);
                        if (chained !== result) {
                            observeSuperseded();
                            suppressNativePromiseRejection(chained, observeSuperseded);
                        }
                    } else if (
                        !attachMediaNativePromiseHandlers(result, () => {}, warnOnce, {
                            shouldRetry: () => !isSuperseded(),
                            onAfterAttach: () => {
                                isSuperseded();
                            },
                        })
                    ) {
                        // Non-Promise value or hostile constructor: fall back to no-op suppression.
                        isSuperseded();
                        suppressNativePromiseRejection(result, isSuperseded);
                    }
                } catch (error) {
                    const supersededBeforeSuppress = isSuperseded();
                    suppressNativePromiseRejection(result, isSuperseded);
                    if (supersededBeforeSuppress || isSuperseded()) return;
                    warnOnce(error);
                }
            }
        }
    }

    /**
     * @param {AudioContext | null} [cachedAudioContext] - Already-read this.audioContext, if available.
     * @param {Promise<AudioWorkletNode> | null} [cachedReady] - Already-read this.ready, if available.
     * @param {AudioWorkletNode | null} [cachedWorkletNode] - Already-read this.workletNode, if available.
     */
    resumeContext(cachedAudioContext, cachedReady, cachedWorkletNode) {
        const resumeContextCount = (audioOutputResumeContextCounts.get(this) || 0) + 1;
        audioOutputResumeContextCounts.set(this, resumeContextCount);
        const readExternalCloseCount = () =>
            (audioOutputCloseCounts.get(this) || 0) - (audioOutputSelfCloseCounts.get(this) || 0);
        const readExternalBackOffCount = () =>
            (audioOutputBackOffCounts.get(this) || 0) - (audioOutputSelfBackOffCounts.get(this) || 0);
        const externalCloseBefore = readExternalCloseCount();
        const externalBackOffBefore = readExternalBackOffCount();
        const selfCloseBefore = audioOutputSelfCloseCounts.get(this) || 0;
        const selfBackOffBefore = audioOutputSelfBackOffCounts.get(this) || 0;
        const closeBeforeEntry = audioOutputCloseCounts.get(this) || 0;
        const resumeBeforeEntry = audioOutputResumeCounts.get(this) || 0;
        const initBeforeEntry = audioOutputInitCounts.get(this) || 0;
        const crashBeforeEntry = audioOutputCrashCounts.get(this) || 0;
        const backOffBeforeEntry = audioOutputBackOffCounts.get(this) || 0;
        const isEntryDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let entrySupersededByGeneration = false;
        const isEntryGenerationSuperseded = () => {
            if (isEntryDataGenerationChanged()) {
                entrySupersededByGeneration = true;
            }
            return entrySupersededByGeneration;
        };
        const isEntrySuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeBeforeEntry ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeBeforeEntry ||
            (audioOutputInitCounts.get(this) || 0) !== initBeforeEntry ||
            (audioOutputCrashCounts.get(this) || 0) !== crashBeforeEntry ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffBeforeEntry ||
            (audioOutputResumeContextCounts.get(this) || 0) !== resumeContextCount ||
            isEntryGenerationSuperseded();
        // Failures are logged where they happen; Connect goes on without sound.
        let init;
        let initCalled = false;
        try {
            const initializeAudioContext = this._initializeAudioContext;
            if (isEntrySuperseded()) return;
            initCalled = true;
            init =
                arguments.length >= 3
                    ? initializeAudioContext.call(this, cachedAudioContext, cachedReady, cachedWorkletNode)
                    : arguments.length >= 2
                      ? initializeAudioContext.call(this, cachedAudioContext, cachedReady)
                      : arguments.length === 1
                        ? initializeAudioContext.call(this, cachedAudioContext)
                        : initializeAudioContext.call(this);
        } catch (error) {
            const didSelfTransition =
                (audioOutputSelfCloseCounts.get(this) || 0) !== selfCloseBefore ||
                (audioOutputSelfBackOffCounts.get(this) || 0) !== selfBackOffBefore;
            const superseded = initCalled
                ? readExternalCloseCount() !== externalCloseBefore ||
                  readExternalBackOffCount() !== externalBackOffBefore ||
                  (audioOutputResumeCounts.get(this) || 0) !== resumeBeforeEntry ||
                  (audioOutputCrashCounts.get(this) || 0) !== crashBeforeEntry ||
                  (audioOutputResumeContextCounts.get(this) || 0) !== resumeContextCount ||
                  (!didSelfTransition && isEntryGenerationSuperseded())
                : isEntrySuperseded();
            if (!superseded) {
                errorMediaQuietly("Could not start the audio player:", error);
            }
            return;
        }
        const closeCountAfterInit = audioOutputCloseCounts.get(this) || 0;
        const resumeCountAfterInit = audioOutputResumeCounts.get(this) || 0;
        const initCountAfterInit = audioOutputInitCounts.get(this) || 0;
        const crashCountAfterInit = audioOutputCrashCounts.get(this) || 0;
        const backOffCountAfterInit = audioOutputBackOffCounts.get(this) || 0;
        const didSelfTransition =
            (audioOutputSelfCloseCounts.get(this) || 0) !== selfCloseBefore ||
            (audioOutputSelfBackOffCounts.get(this) || 0) !== selfBackOffBefore;
        const isPostInitDataGenerationChanged = didSelfTransition
            ? createOwnDataChangeChecker(this, "generation")
            : isEntryDataGenerationChanged;
        let postInitSupersededByGeneration = false;
        const isPostInitGenerationSuperseded = () => {
            if (isPostInitDataGenerationChanged()) {
                postInitSupersededByGeneration = true;
            }
            return postInitSupersededByGeneration;
        };
        const isSupersededAfterInit = () =>
            readExternalCloseCount() !== externalCloseBefore ||
            readExternalBackOffCount() !== externalBackOffBefore ||
            (audioOutputCloseCounts.get(this) || 0) !== closeCountAfterInit ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeBeforeEntry ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCountAfterInit ||
            (audioOutputInitCounts.get(this) || 0) !== initCountAfterInit ||
            (audioOutputCrashCounts.get(this) || 0) !== crashBeforeEntry ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCountAfterInit ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCountAfterInit ||
            (audioOutputResumeContextCounts.get(this) || 0) !== resumeContextCount ||
            isPostInitGenerationSuperseded();
        let ready = null;
        try {
            ready = init ? init.ready : null;
        } catch {
            // Best effort; ignore throwing init.ready getters while resuming playback.
        }
        if (isSupersededAfterInit()) {
            suppressNativePromiseRejection(ready);
            return;
        }
        suppressPromiseRejection(ready, () => !isSupersededAfterInit());
        if (isSupersededAfterInit()) return;
        let audioContext = null;
        try {
            audioContext = init ? init.audioContext : null;
        } catch {
            // Best effort; skip resuming an unreadable audioContext.
        }
        if (isSupersededAfterInit()) return;
        runAudioOutputMethodIf(this, "_resumeAudioContext", () => !isSupersededAfterInit(), audioContext);
    }

    /**
     * Creates the audio context and worklet once; later calls return the same
     * promise, so concurrent chunks can't create a second context. If the
     * worklet fails to load (e.g. during a deploy), or the browser refuses
     * the context, calls return that rejection for a while (1 s, doubling to
     * 30 s), so a response's chunks don't each build a context and refetch
     * the worklet; the first call after that, or a resume(), starts over.
     */
    initializeAudioContext() {
        return this._initializeAudioContext().ready;
    }

    /**
     * @param {AudioContext | null} [cachedAudioContext] - Already-read this.audioContext, if available.
     * @param {Promise<AudioWorkletNode> | null} [cachedReady] - Already-read this.ready, if available.
     * @param {AudioWorkletNode | null} [cachedWorkletNode] - Already-read this.workletNode, if available.
     * @returns {{ ready: Promise<AudioWorkletNode>, audioContext: AudioContext | null }}
     */
    _initializeAudioContext(cachedAudioContext, cachedReady, cachedWorkletNode) {
        const rejectedSuperseded = () => {
            const rejected = Promise.reject(new Error("Audio player initialization superseded"));
            rejected.catch(() => {});
            supersededAudioOutputPromises.add(rejected);
            return rejected;
        };
        let expectedCloseCount = audioOutputCloseCounts.get(this) || 0;
        const expectedRealCloseCount = readAudioOutputRealCloseCount(this);
        const resumeBeforeEntry = audioOutputResumeCounts.get(this) || 0;
        const initBeforeEntry = audioOutputInitCounts.get(this) || 0;
        const crashBeforeEntry = audioOutputCrashCounts.get(this) || 0;
        const backOffBeforeEntry = audioOutputBackOffCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isEntrySuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== expectedCloseCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeBeforeEntry ||
            (audioOutputInitCounts.get(this) || 0) !== initBeforeEntry ||
            (audioOutputCrashCounts.get(this) || 0) !== crashBeforeEntry ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffBeforeEntry ||
            isGenerationSuperseded();
        const canRunEntryClose = () =>
            readAudioOutputRealCloseCount(this) === expectedRealCloseCount &&
            (audioOutputResumeCounts.get(this) || 0) === resumeBeforeEntry &&
            (audioOutputInitCounts.get(this) || 0) === initBeforeEntry &&
            (audioOutputCrashCounts.get(this) || 0) === crashBeforeEntry &&
            (audioOutputBackOffCounts.get(this) || 0) === backOffBeforeEntry &&
            !isGenerationSuperseded();
        let currentAudioContext = arguments.length >= 1 ? cachedAudioContext || null : this.audioContext;
        if (isEntrySuperseded()) {
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        let hasCachedReady = arguments.length >= 2;
        /** @type {Promise<AudioWorkletNode> | null | undefined} */
        let existingReady = cachedReady;
        let hasCachedWorkletNode = arguments.length >= 3;
        /** @type {AudioWorkletNode | null | undefined} */
        let staleWorkletNode = cachedWorkletNode;
        const currentContextState = readAudioContextState(currentAudioContext);
        if (isEntrySuperseded()) {
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        if (currentContextState === "closed") {
            if (!hasCachedReady) {
                existingReady = readAudioOutputReady(this) || null;
                if (isEntrySuperseded()) {
                    return { ready: rejectedSuperseded(), audioContext: null };
                }
            }
            const ranClose = runAudioOutputMethodIf(
                this,
                "close",
                canRunEntryClose,
                currentAudioContext,
                hasCachedWorkletNode ? staleWorkletNode || null : undefined,
                existingReady || null
            );
            if (!ranClose) {
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            audioOutputSelfCloseCounts.set(this, (audioOutputSelfCloseCounts.get(this) || 0) + 1);
            expectedCloseCount += 1;
            isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
            if (isEntrySuperseded()) {
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            currentAudioContext = null;
            hasCachedReady = true;
            existingReady = null;
            hasCachedWorkletNode = true;
            staleWorkletNode = null;
        }
        if (!hasCachedReady) {
            const trackReadyRead = isWeakKey(this) && !readingAudioOutputReady.has(this);
            if (trackReadyRead) {
                readingAudioOutputReady.add(this);
            }
            try {
                existingReady = this.ready;
            } finally {
                if (trackReadyRead) {
                    readingAudioOutputReady.delete(this);
                }
            }
            if (isEntrySuperseded()) {
                return { ready: rejectedSuperseded(), audioContext: null };
            }
        }
        if (existingReady) return { ready: existingReady, audioContext: currentAudioContext || null };
        const existingFailed = this.failed;
        if (isEntrySuperseded()) {
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        if (existingFailed) {
            const retryAt = this.retryAt;
            if (isEntrySuperseded()) {
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            if (typeof retryAt !== "number" || retryAt === Infinity || Number.isNaN(retryAt)) {
                return { ready: existingFailed, audioContext: null };
            }
            const now = readMediaPerformanceNow();
            if (isEntrySuperseded()) {
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            if (!Number.isFinite(now) || now < retryAt) {
                return { ready: existingFailed, audioContext: null };
            }
        }
        const initGen = (audioOutputInitCounts.get(this) || 0) + 1;
        audioOutputInitCounts.set(this, initGen);
        const closeBefore = audioOutputCloseCounts.get(this) || 0;
        const resumeBefore = audioOutputResumeCounts.get(this) || 0;
        let expectedBackOffCount = audioOutputBackOffCounts.get(this) || 0;
        let aborted = false;
        const isReplaced = () => (audioOutputInitCounts.get(this) || 0) !== initGen;
        const isLifecycleSuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeBefore ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeBefore ||
            (audioOutputBackOffCounts.get(this) || 0) !== expectedBackOffCount ||
            isReplaced();
        const isLifecycleOrGenerationSuperseded = () => {
            const genSuperseded = isGenerationSuperseded();
            return isLifecycleSuperseded() || genSuperseded;
        };
        const isSuperseded = () => aborted || isLifecycleSuperseded();
        const isSyncInitSuperseded = () => aborted || isLifecycleOrGenerationSuperseded();
        const isInitOwnedForLog = () => !isLifecycleOrGenerationSuperseded();

        const existingWorkletNode = hasCachedWorkletNode
            ? staleWorkletNode || null
            : readTeardownField(() => this.workletNode);
        if (isSyncInitSuperseded()) {
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        if (existingWorkletNode || currentAudioContext) {
            const staleRecord = {
                audioContext: currentAudioContext,
                closed: false,
                workletNode: existingWorkletNode,
                nodeReleased: false,
            };
            const shouldReleaseWorklet =
                Boolean(existingWorkletNode) && !isAudioOutputWorkletReleased(this, existingWorkletNode);
            if (shouldReleaseWorklet) {
                staleRecord.nodeReleased = true;
                markAudioOutputWorkletReleased(this, existingWorkletNode);
            }
            registerAudioOutputInit(this, staleRecord);
            try {
                if (existingWorkletNode) {
                    writeTeardownField(() => {
                        this.workletNode = null;
                    });
                    isGenerationSuperseded();
                    if (shouldReleaseWorklet) {
                        if (currentAudioContext && readAudioContextState(currentAudioContext) !== "closed") {
                            isGenerationSuperseded();
                            try {
                                const port = existingWorkletNode.port;
                                isGenerationSuperseded();
                                const postMessage = port ? /** @type {unknown} */ (port.postMessage) : null;
                                isGenerationSuperseded();
                                if (typeof postMessage === "function") {
                                    postMessage.call(port, "clear");
                                }
                            } catch {
                                // Best effort; the stale worklet node is disconnected below.
                            }
                        }
                        releaseAudioWorkletNode(existingWorkletNode, isInitOwnedForLog);
                    }
                }
                if (currentAudioContext) {
                    const closeStaleContext = () => {
                        if (staleRecord.closed || isAudioOutputContextClosed(this, currentAudioContext)) {
                            return;
                        }
                        staleRecord.closed = true;
                        markAudioOutputContextClosed(this, currentAudioContext);
                        runAudioOutputCloseContext(this, currentAudioContext, null, isInitOwnedForLog);
                    };
                    if (isSyncInitSuperseded()) {
                        if (!isReplaced()) {
                            clearOwnedMediaField(
                                this,
                                "audioContext",
                                currentAudioContext,
                                () => false,
                                () => !isReplaced()
                            );
                        }
                        closeStaleContext();
                        return { ready: rejectedSuperseded(), audioContext: null };
                    }
                    let clearError = null;
                    let hasClearError = false;
                    try {
                        this.audioContext = null;
                    } catch (error) {
                        clearError = error;
                        hasClearError = true;
                    } finally {
                        closeStaleContext();
                    }
                    if (isSyncInitSuperseded()) {
                        return { ready: rejectedSuperseded(), audioContext: null };
                    }
                    if (hasClearError) {
                        throw clearError;
                    }
                }
            } finally {
                unregisterAudioOutputInit(this, staleRecord);
            }
        }
        if (isSyncInitSuperseded()) {
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        const generation = this.generation;
        if (isSyncInitSuperseded()) {
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        const hadOwnDataGeneration = hasOwnDataProperty(this, "generation");
        isDataGenerationChanged = () =>
            isOwnDataFieldChanged(this, "generation", generation, hadOwnDataGeneration);
        const observeGenerationSuperseded = () => {
            if (isLifecycleOrGenerationSuperseded()) return true;
            try {
                if (!isSameMediaGeneration(this.generation, generation)) {
                    supersededByGeneration = true;
                    return true;
                }
            } catch {
                // Treat unreadable generation as still current so the error surfaces.
            }
            return isLifecycleOrGenerationSuperseded();
        };
        const isInitOwned = () => !isSyncInitSuperseded();
        let audioContext;
        try {
            const AudioContextCtor = getAudioContextConstructor();
            if (isSyncInitSuperseded()) {
                aborted = true;
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            if (!AudioContextCtor) {
                throw new Error("AudioContext is not supported in this browser");
            }
            audioContext = new AudioContextCtor({ sampleRate: 24000 });
        } catch (error) {
            // E.g. no audio device, an unsupported sample rate, or a browser
            // without Web Audio. Callers get a rejection rather than a throw,
            // so Connect still opens the session.
            let wasSuperseded = isSyncInitSuperseded() || observeGenerationSuperseded();
            if (!wasSuperseded) {
                errorMediaQuietly("Could not create the audio player:", error);
                wasSuperseded = isSyncInitSuperseded() || observeGenerationSuperseded();
            }
            aborted = true;
            const failed = Promise.reject(error);
            failed.catch(() => {});
            if (wasSuperseded) {
                supersededAudioOutputPromises.add(failed);
            } else if (runAudioOutputSelfBackOff(this, () => !observeGenerationSuperseded(), failed)) {
                expectedBackOffCount += 1;
            } else if (observeGenerationSuperseded()) {
                supersededAudioOutputPromises.add(failed);
            }
            return { ready: failed, audioContext: null };
        }
        const initRecord = {
            audioContext,
            closed: false,
            /** @type {unknown} */
            workletNode: null,
            nodeReleased: false,
        };
        registerAudioOutputInit(this, initRecord);
        let contextClosed = false;
        const closeOnce = () => {
            if (contextClosed || initRecord.closed || isAudioOutputContextClosed(this, audioContext)) return;
            contextClosed = true;
            initRecord.closed = true;
            markAudioOutputContextClosed(this, audioContext);
            runAudioOutputCloseContext(this, audioContext, null, isInitOwnedForLog);
        };
        /** @param {AudioWorkletNode | null | undefined} node */
        const releaseNodeOnce = (node) => {
            if (!node || initRecord.nodeReleased || isAudioOutputWorkletReleased(this, node)) return;
            initRecord.nodeReleased = true;
            markAudioOutputWorkletReleased(this, node);
            releaseAudioWorkletNode(node, isInitOwnedForLog);
        };
        if (isSyncInitSuperseded()) {
            aborted = true;
            closeOnce();
            unregisterAudioOutputInit(this, initRecord);
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        // Browsers leave out audioWorklet on insecure pages (plain http from
        // another machine); reject like a failed load rather than throw.
        let loaded;
        let moduleResult;
        try {
            const audioWorklet = audioContext.audioWorklet;
            if (isSyncInitSuperseded()) {
                aborted = true;
                closeOnce();
                unregisterAudioOutputInit(this, initRecord);
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            if (audioWorklet) {
                const addModule = audioWorklet.addModule;
                if (isSyncInitSuperseded()) {
                    aborted = true;
                    closeOnce();
                    unregisterAudioOutputInit(this, initRecord);
                    return { ready: rejectedSuperseded(), audioContext: null };
                }
                if (typeof addModule !== "function") {
                    throw new TypeError("AudioWorklet.addModule is not a function");
                }
                moduleResult = addModule.call(audioWorklet, "/frontend/pcm-processor.js");
                if (isSyncInitSuperseded()) {
                    suppressNativePromiseRejection(moduleResult);
                    aborted = true;
                    closeOnce();
                    unregisterAudioOutputInit(this, initRecord);
                    return { ready: rejectedSuperseded(), audioContext: null };
                }
                loaded = toSafePromise(moduleResult, isInitOwned, { ignoreValue: true });
            } else {
                loaded = Promise.reject(new Error("AudioWorklet is unavailable: the page needs HTTPS or localhost"));
            }
        } catch (error) {
            const wasSupersededBeforeSuppress = isSyncInitSuperseded() || observeGenerationSuperseded();
            suppressNativePromiseRejection(moduleResult, () => isSyncInitSuperseded() || observeGenerationSuperseded());
            const wasSupersededBeforeLog =
                wasSupersededBeforeSuppress || isSyncInitSuperseded() || observeGenerationSuperseded();
            if (!wasSupersededBeforeLog) {
                errorMediaQuietly("Could not load the audio player:", error);
            }
            const wasSuperseded = wasSupersededBeforeLog || isSyncInitSuperseded() || observeGenerationSuperseded();
            aborted = true;
            closeOnce();
            unregisterAudioOutputInit(this, initRecord);
            const failed = Promise.reject(error);
            failed.catch(() => {});
            if (wasSuperseded || observeGenerationSuperseded()) {
                supersededAudioOutputPromises.add(failed);
            } else if (runAudioOutputSelfBackOff(this, () => !observeGenerationSuperseded(), failed)) {
                expectedBackOffCount += 1;
            } else if (!isInitOwnedForLog() || observeGenerationSuperseded()) {
                supersededAudioOutputPromises.add(failed);
            }
            return { ready: failed, audioContext: null };
        }
        if (isSyncInitSuperseded()) {
            aborted = true;
            loaded.catch(() => {});
            closeOnce();
            unregisterAudioOutputInit(this, initRecord);
            return { ready: rejectedSuperseded(), audioContext: null };
        }
        let staleInitStateCleared = false;
        let syncRollbackRan = false;
        const ready = loaded.then(() => {
            const abortIfSuperseded = () => {
                const supersededBeforeGen = isSyncInitSuperseded();
                const generationMismatch = !supersededBeforeGen && !isSameMediaGeneration(this.generation, generation);
                if (generationMismatch) {
                    supersededByGeneration = true;
                }
                if (supersededBeforeGen || generationMismatch || isSyncInitSuperseded()) {
                    aborted = true;
                    supersededAudioOutputPromises.add(ready);
                    closeOnce();
                    throw new Error("Audio player initialization superseded");
                }
            };
            const abortIfContextClosed = () => {
                const contextState = readAudioContextState(audioContext);
                abortIfSuperseded();
                if (contextState === "closed") {
                    aborted = true;
                    supersededAudioOutputPromises.add(ready);
                    bumpMediaGeneration(this, "generation", () => !isLifecycleSuperseded());
                    if (!isReplaced()) {
                        try {
                            this.audioContext = null;
                        } catch {
                            // Best effort; continue cleanup.
                        }
                    }
                    if (!isReplaced()) {
                        try {
                            this.ready = null;
                        } catch {
                            // Best effort; continue cleanup.
                        }
                    }
                    throw new Error("Audio context closed during initialization");
                }
            };
            abortIfSuperseded();
            abortIfContextClosed();
            const AudioWorkletNodeCtor = getAudioWorkletNodeConstructor();
            abortIfSuperseded();
            abortIfContextClosed();
            if (!AudioWorkletNodeCtor) {
                throw new Error("AudioWorkletNode is not supported in this browser");
            }
            const workletNode = new AudioWorkletNodeCtor(audioContext, "pcm-processor", {
                outputChannelCount: [1],
            });
            initRecord.workletNode = workletNode;
            let workletNodeAttempted = false;
            const checkCurrent = () => {
                const supersededBeforeGen = isSyncInitSuperseded();
                const generationMismatch = !supersededBeforeGen && !isSameMediaGeneration(this.generation, generation);
                if (generationMismatch) {
                    supersededByGeneration = true;
                }
                if (supersededBeforeGen || generationMismatch || isSyncInitSuperseded()) {
                    aborted = true;
                    supersededAudioOutputPromises.add(ready);
                    throw new Error("Audio player initialization superseded");
                }
            };
            try {
                checkCurrent();
                workletNode.onprocessorerror = (event) => {
                    const isInitInvalidated = () =>
                        aborted ||
                        supersededByGeneration ||
                        (audioOutputCloseCounts.get(this) || 0) !== closeBefore ||
                        isReplaced();
                    if (isInitInvalidated()) {
                        return;
                    }
                    const fallback = LiveAudioOutputManager.prototype.processorFailed;
                    const beforeCloseCount = audioOutputCloseCounts.get(this) || 0;
                    const beforeResumeCount = audioOutputResumeCounts.get(this) || 0;
                    const beforeInitCount = audioOutputInitCounts.get(this) || 0;
                    const beforeCrashCount = audioOutputCrashCounts.get(this) || 0;
                    const beforeBackOffCount = audioOutputBackOffCounts.get(this) || 0;
                    const lifecycleChanged = () =>
                        isInitInvalidated() ||
                        (audioOutputCloseCounts.get(this) || 0) !== beforeCloseCount ||
                        (audioOutputResumeCounts.get(this) || 0) !== beforeResumeCount ||
                        (audioOutputInitCounts.get(this) || 0) !== beforeInitCount ||
                        (audioOutputCrashCounts.get(this) || 0) !== beforeCrashCount ||
                        (audioOutputBackOffCounts.get(this) || 0) !== beforeBackOffCount;
                    const currentWorkletNode = readTeardownField(() => this.workletNode);
                    if (lifecycleChanged() || currentWorkletNode !== workletNode) {
                        return;
                    }
                    const isNodeStillOwned = () =>
                        !lifecycleChanged() &&
                        readTeardownField(() => this.workletNode) === workletNode &&
                        !lifecycleChanged();
                    /** @type {unknown} */
                    let called = null;
                    try {
                        const handler = this.processorFailed;
                        if (!isNodeStillOwned()) {
                            return;
                        }
                        if (typeof handler !== "function") {
                            throw new TypeError("processorFailed is not a function");
                        }
                        called = handler;
                        handler.call(this, workletNode, event);
                    } catch {
                        if (isNodeStillOwned() && called !== fallback && typeof fallback === "function") {
                            try {
                                fallback.call(this, workletNode, event);
                            } catch {
                                // Best effort; never let processor failure handling escape the callback.
                            }
                        }
                    }
                };
                checkCurrent();
                const connectWorklet = /** @type {(destination: AudioNode) => AudioNode} */ (workletNode.connect);
                checkCurrent();
                const destination = audioContext.destination;
                checkCurrent();
                connectWorklet.call(workletNode, destination);
                checkCurrent();
                workletNodeAttempted = true;
                this.workletNode = workletNode;
                checkCurrent();
                const startedAt = readMediaPerformanceNow();
                checkCurrent();
                this.startedAt = Number.isFinite(startedAt) ? startedAt : NaN;
                checkCurrent();
                this.failed = null;
                checkCurrent();
                this.retryDelayMs = 0;
                checkCurrent();
            } catch (error) {
                if (workletNodeAttempted && !isReplaced()) {
                    let sameGeneration = !isSuperseded();
                    if (sameGeneration) {
                        try {
                            sameGeneration = isSameMediaGeneration(this.generation, generation);
                        } catch {
                            // Best effort: getter threw, so treat this attempt as still current unless replaced.
                        }
                        if (isSuperseded()) {
                            sameGeneration = false;
                        }
                    }
                    if (!isReplaced()) {
                        const closeBeforeWorkletRead = audioOutputCloseCounts.get(this) || 0;
                        const resumeBeforeWorkletRead = audioOutputResumeCounts.get(this) || 0;
                        const backOffBeforeWorkletRead = audioOutputBackOffCounts.get(this) || 0;
                        clearOwnedMediaField(
                            this,
                            "workletNode",
                            workletNode,
                            () => sameGeneration && !isSuperseded(),
                            () =>
                                !isReplaced() &&
                                (audioOutputCloseCounts.get(this) || 0) === closeBeforeWorkletRead &&
                                (audioOutputResumeCounts.get(this) || 0) === resumeBeforeWorkletRead &&
                                (audioOutputBackOffCounts.get(this) || 0) === backOffBeforeWorkletRead
                        );
                    }
                }
                if (
                    !isReplaced() &&
                    ((workletNodeAttempted && (audioOutputResumeCounts.get(this) || 0) !== resumeBefore) ||
                        ((audioOutputCloseCounts.get(this) || 0) === closeBefore &&
                            (audioOutputBackOffCounts.get(this) || 0) !== expectedBackOffCount))
                ) {
                    clearStaleInitState();
                }
                releaseNodeOnce(workletNode);
                throw error;
            }
            unregisterAudioOutputInit(this, initRecord);
            return workletNode;
        });
        const clearStaleInitState = () => {
            if (staleInitStateCleared) return;
            staleInitStateCleared = true;
            supersededAudioOutputPromises.add(ready);
            if (audioOutputLastReady.get(this) === ready) {
                audioOutputLastReady.delete(this);
            }
            const closeBeforeAudioContextRead = audioOutputCloseCounts.get(this) || 0;
            const resumeBeforeAudioContextRead = audioOutputResumeCounts.get(this) || 0;
            const backOffBeforeAudioContextRead = audioOutputBackOffCounts.get(this) || 0;
            clearOwnedMediaField(
                this,
                "audioContext",
                audioContext,
                () => false,
                () =>
                    !isReplaced() &&
                    (audioOutputCloseCounts.get(this) || 0) === closeBeforeAudioContextRead &&
                    (audioOutputResumeCounts.get(this) || 0) === resumeBeforeAudioContextRead &&
                    (audioOutputBackOffCounts.get(this) || 0) === backOffBeforeAudioContextRead
            );
            if (!isReplaced()) {
                const closeBeforeReadyRead = audioOutputCloseCounts.get(this) || 0;
                const resumeBeforeReadyRead = audioOutputResumeCounts.get(this) || 0;
                const backOffBeforeReadyRead = audioOutputBackOffCounts.get(this) || 0;
                const trackCatchReadyRead = isWeakKey(this) && !readingAudioOutputReady.has(this);
                if (trackCatchReadyRead) {
                    readingAudioOutputReady.add(this);
                }
                try {
                    clearOwnedMediaField(
                        this,
                        "ready",
                        ready,
                        () => false,
                        () =>
                            !isReplaced() &&
                            (audioOutputCloseCounts.get(this) || 0) === closeBeforeReadyRead &&
                            (audioOutputResumeCounts.get(this) || 0) === resumeBeforeReadyRead &&
                            (audioOutputBackOffCounts.get(this) || 0) === backOffBeforeReadyRead
                    );
                } finally {
                    if (trackCatchReadyRead) {
                        readingAudioOutputReady.delete(this);
                    }
                }
            }
        };
        ready.catch((error) => {
            try {
                if (isSyncInitSuperseded()) return;
                let currentGeneration;
                try {
                    currentGeneration = this.generation;
                } catch {
                    if (isSyncInitSuperseded()) return;
                    let audioContextReadable = false;
                    let audioContextReplaced = false;
                    let clearAudioContext = false;
                    try {
                        const currentAc = this.audioContext;
                        audioContextReadable = true;
                        clearAudioContext = currentAc === audioContext;
                        audioContextReplaced = Boolean(currentAc) && currentAc !== audioContext;
                    } catch {
                        // Unreadable; fall back below unless ready shows a replacement session.
                    }
                    if (isSyncInitSuperseded()) return;
                    let readyReadable = false;
                    let readyReplaced = false;
                    let clearReady = false;
                    const trackRollbackReadyRead = isWeakKey(this) && !readingAudioOutputReady.has(this);
                    if (trackRollbackReadyRead) {
                        readingAudioOutputReady.add(this);
                    }
                    try {
                        const currentReady = this.ready;
                        readyReadable = true;
                        clearReady = currentReady === ready;
                        readyReplaced = Boolean(currentReady) && currentReady !== ready;
                    } catch {
                        // Unreadable; fall back below unless audioContext shows a replacement session.
                    } finally {
                        if (trackRollbackReadyRead) {
                            readingAudioOutputReady.delete(this);
                        }
                    }
                    if (isSyncInitSuperseded()) return;
                    if (clearAudioContext || (!audioContextReadable && !readyReplaced)) {
                        writeTeardownField(() => {
                            this.audioContext = null;
                        });
                    }
                    if (isSyncInitSuperseded()) return;
                    if (clearReady || (!readyReadable && !audioContextReplaced)) {
                        writeTeardownField(() => {
                            this.ready = null;
                        });
                    }
                    return;
                }
                if (!isSameMediaGeneration(currentGeneration, generation)) {
                    supersededByGeneration = true;
                }
                if (isSyncInitSuperseded()) return;
                errorMediaQuietly("Could not load the audio player:", error);
                if (isSyncInitSuperseded()) return;
                // Chrome and Firefox remember a failed module fetch per
                // context and reject a retry without fetching, so the next
                // attempt needs a new context.
                try {
                    this.audioContext = null;
                } catch {
                    // Best effort; continue cleanup below.
                }
                if (isSyncInitSuperseded()) return;
                try {
                    this.ready = null;
                } catch {
                    // Best effort; continue cleanup below.
                }
                if (isSyncInitSuperseded()) return;
                if (runAudioOutputSelfBackOff(this, () => !isSyncInitSuperseded(), ready)) {
                    expectedBackOffCount += 1;
                }
                aborted = true;
            } finally {
                if (
                    !syncRollbackRan &&
                    !isReplaced() &&
                    (audioOutputCloseCounts.get(this) || 0) === closeBefore &&
                    (audioOutputResumeCounts.get(this) || 0) === resumeBefore &&
                    (audioOutputBackOffCounts.get(this) || 0) !== expectedBackOffCount
                ) {
                    clearStaleInitState();
                }
                closeOnce();
                unregisterAudioOutputInit(this, initRecord);
            }
        });
        let audioContextAttempted = false;
        let readyAttempted = false;
        const rollbackSyncSetup = () => {
            syncRollbackRan = true;
            aborted = true;
            supersededAudioOutputPromises.add(ready);
            if (audioOutputLastReady.get(this) === ready) {
                audioOutputLastReady.delete(this);
            }
            if (audioContextAttempted && !isReplaced()) {
                clearOwnedMediaField(this, "audioContext", audioContext, () => !isReplaced(), () => !isReplaced());
            }
            if (readyAttempted && !isReplaced()) {
                const trackRollbackReadyRead = isWeakKey(this) && !readingAudioOutputReady.has(this);
                if (trackRollbackReadyRead) {
                    readingAudioOutputReady.add(this);
                }
                try {
                    clearOwnedMediaField(this, "ready", ready, () => !isReplaced(), () => !isReplaced());
                } finally {
                    if (trackRollbackReadyRead) {
                        readingAudioOutputReady.delete(this);
                    }
                }
            }
            closeOnce();
            unregisterAudioOutputInit(this, initRecord);
        };
        try {
            audioContextAttempted = true;
            this.audioContext = audioContext;
            if (isSyncInitSuperseded()) {
                rollbackSyncSetup();
                return { ready: rejectedSuperseded(), audioContext: null };
            }
            readyAttempted = true;
            audioOutputLastReady.set(this, ready);
            this.ready = ready;
            if (isSyncInitSuperseded()) {
                rollbackSyncSetup();
                return { ready: rejectedSuperseded(), audioContext: null };
            }
        } catch (error) {
            rollbackSyncSetup();
            throw error;
        }
        return { ready, audioContext };
    }

    /**
     * The worklet threw (in its constructor or process()), so the browser
     * stopped it and the node plays nothing from now on. Drops the context so
     * a later chunk builds a new one, after 1 s, doubling to 30 s across
     * crashes (so a worklet that throws on every chunk isn't rebuilt per
     * chunk), and reports the first crash since Connect. A player that ran
     * for PLAYER_CRASH_RESET_MS before crashing waits 1 s again, so a few
     * crashes spread over a long session don't each mute it for 30 s.
     * @param {AudioWorkletNode} workletNode
     * @param {Event} event
     */
    processorFailed(workletNode, event) {
        const closeBefore = audioOutputCloseCounts.get(this) || 0;
        const crashBefore = audioOutputCrashCounts.get(this) || 0;
        const resumeBefore = audioOutputResumeCounts.get(this) || 0;
        const initBefore = audioOutputInitCounts.get(this) || 0;
        const backOffBefore = audioOutputBackOffCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        let currentWorkletNode;
        try {
            currentWorkletNode = this.workletNode;
        } catch {
            return;
        }
        if (
            (audioOutputCloseCounts.get(this) || 0) !== closeBefore ||
            (audioOutputCrashCounts.get(this) || 0) !== crashBefore ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeBefore ||
            (audioOutputInitCounts.get(this) || 0) !== initBefore ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffBefore ||
            isGenerationSuperseded() ||
            currentWorkletNode !== workletNode
        ) {
            return; // Already replaced or superseded.
        }
        const closeCount = closeBefore + 1;
        audioOutputCloseCounts.set(this, closeCount);
        const crashCount = crashBefore + 1;
        audioOutputCrashCounts.set(this, crashCount);
        const resumeCount = resumeBefore;
        const initCount = initBefore;
        const backOffCount = backOffBefore;
        const isSuperseded = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            isGenerationSuperseded();
        const wasResetByCloseOrResume = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount;
        const wasResetOnly = () =>
            (audioOutputCrashCounts.get(this) || 0) === crashCount &&
            (audioOutputBackOffCounts.get(this) || 0) === backOffCount &&
            wasResetByCloseOrResume();
        errorMediaQuietly("The audio player stopped:", event);
        if (isSuperseded()) return;
        bumpMediaGeneration(this, "generation", () => !isSuperseded());
        isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        if (isSuperseded()) return;
        const audioContext = readTeardownField(() => this.audioContext);
        if (isSuperseded()) return;
        const teardownRecord = {
            audioContext,
            closed: false,
            workletNode,
            nodeReleased: false,
        };
        registerAudioOutputInit(this, teardownRecord);
        const disconnectOnce = () => {
            if (!workletNode || teardownRecord.nodeReleased || isAudioOutputWorkletReleased(this, workletNode)) return;
            teardownRecord.nodeReleased = true;
            markAudioOutputWorkletReleased(this, workletNode);
            disconnectAudioWorkletNode(workletNode, () => !isSuperseded());
        };
        const closeContextOnce = () => {
            if (!audioContext || teardownRecord.closed || isAudioOutputContextClosed(this, audioContext)) return;
            teardownRecord.closed = true;
            markAudioOutputContextClosed(this, audioContext);
            runAudioOutputCloseContext(this, audioContext, null, () => !isSuperseded());
        };
        try {
            writeTeardownField(() => {
                this.workletNode = null;
            });
            if (!isSuperseded()) {
                writeTeardownField(() => {
                    this.audioContext = null;
                });
            }
            if (!isSuperseded()) {
                const ready = readAudioOutputReady(this) || null;
                if (!isSuperseded()) {
                    markAudioOutputReadySuperseded(this, ready, () => !isSuperseded());
                    if (!isSuperseded()) {
                        writeTeardownField(() => {
                            this.ready = null;
                        });
                    }
                }
            }
            disconnectOnce();
            closeContextOnce();
            if (isSuperseded()) return;
            const startedAt = readTeardownField(() => this.startedAt);
            if (isSuperseded()) return;
            const now = readMediaPerformanceNow();
            if (isSuperseded()) return;
            const elapsedMs =
                typeof startedAt === "number" && Number.isFinite(startedAt) && Number.isFinite(now)
                    ? now - startedAt
                    : NaN;
            const previousDelayMs =
                elapsedMs >= PLAYER_CRASH_RESET_MS ? 0 : readTeardownField(() => this.crashDelayMs);
            if (isSuperseded()) return;
            const crashDelayMs = nextBackoffDelayMs(previousDelayMs);
            const wasCrashDelayResetOnly = () =>
                (audioOutputCrashCounts.get(this) || 0) === crashCount && wasResetByCloseOrResume();
            writeTeardownField(() => {
                this.crashDelayMs = crashDelayMs;
            });
            if (isSuperseded()) {
                if (
                    wasCrashDelayResetOnly() &&
                    readTeardownField(() => this.crashDelayMs) === crashDelayMs &&
                    wasCrashDelayResetOnly()
                ) {
                    writeTeardownField(() => {
                        this.crashDelayMs = 0;
                    });
                }
                return;
            }
            const failed = Promise.reject(new Error("The audio player stopped"));
            failed.catch(() => {});
            writeTeardownField(() => {
                this.failed = failed;
            });
            if (isSuperseded()) {
                if (wasResetOnly()) {
                    clearOwnedMediaField(this, "failed", failed, () => false, wasResetOnly);
                }
                return;
            }
            const retryAt = Number.isFinite(now) ? now + crashDelayMs : Infinity;
            writeTeardownField(() => {
                this.retryAt = retryAt;
            });
            if (isSuperseded()) {
                if (wasResetOnly() && readTeardownField(() => this.retryAt) === retryAt && wasResetOnly()) {
                    writeTeardownField(() => {
                        this.retryAt = 0;
                    });
                }
                return;
            }
            const reason = "The audio player stopped, so some of the model's speech wasn't played.";
            runAudioOutputMethodIf(this, "reportFailure", () => !isSuperseded(), reason);
        } finally {
            unregisterAudioOutputInit(this, teardownRecord);
        }
    }

    /**
     * Tells the user, once per Connect, that the player crashed or couldn't
     * start (e.g. its worklet failed to load during a deploy), so the model's
     * speech is being dropped while its transcript goes on.
     */
    reportFailure(reason = "The audio player couldn't start, so the model's speech isn't playing.") {
        const defaultReason = "The audio player couldn't start, so the model's speech isn't playing.";
        const reportCount = (audioOutputReportCounts.get(this) || 0) + 1;
        audioOutputReportCounts.set(this, reportCount);
        const closeCount = audioOutputCloseCounts.get(this) || 0;
        const resumeCount = audioOutputResumeCounts.get(this) || 0;
        const initCount = audioOutputInitCounts.get(this) || 0;
        const backOffCount = audioOutputBackOffCounts.get(this) || 0;
        const isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioOutputReportCounts.get(this) || 0) !== reportCount ||
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            isGenerationSuperseded();
        if (readTeardownField(() => this.crashReported)) return;
        if (isSuperseded()) return;
        let normalizedReason = defaultReason;
        if (typeof reason === "string") {
            normalizedReason = reason.trim() || defaultReason;
        } else if (reason !== null && reason !== undefined && typeof reason !== "symbol") {
            const formatted = formatMediaError(reason);
            normalizedReason = formatted === "unknown error" ? defaultReason : formatted;
        }
        if (isSuperseded()) return;
        writeTeardownField(() => {
            this.crashReported = true;
        });
        const wasResetOnly = () =>
            (audioOutputReportCounts.get(this) || 0) === reportCount &&
            ((audioOutputCloseCounts.get(this) || 0) !== closeCount ||
                (audioOutputResumeCounts.get(this) || 0) !== resumeCount);
        if (isSuperseded()) {
            if (wasResetOnly() && readTeardownField(() => this.crashReported) === true && wasResetOnly()) {
                writeTeardownField(() => {
                    this.crashReported = false;
                });
            }
            return;
        }
        invokeMediaCallbackIf(
            this,
            "onPlayerError",
            () => !isSuperseded(),
            `${normalizedReason} It restarts on its own; if the model stays silent, disconnect and connect again.`
        );
    }

    /** @param {Promise<AudioWorkletNode>} failed */
    backOff(failed) {
        const backOffCount = (audioOutputBackOffCounts.get(this) || 0) + 1;
        audioOutputBackOffCounts.set(this, backOffCount);
        const closeCount = audioOutputCloseCounts.get(this) || 0;
        const crashCount = audioOutputCrashCounts.get(this) || 0;
        const resumeCount = audioOutputResumeCounts.get(this) || 0;
        const initCount = audioOutputInitCounts.get(this) || 0;
        const isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioOutputBackOffCounts.get(this) || 0) !== backOffCount ||
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputCrashCounts.get(this) || 0) !== crashCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount ||
            (audioOutputInitCounts.get(this) || 0) !== initCount ||
            isGenerationSuperseded();
        const wasResetByCloseOrResume = () =>
            (audioOutputCloseCounts.get(this) || 0) !== closeCount ||
            (audioOutputResumeCounts.get(this) || 0) !== resumeCount;
        const wasResetOnly = () =>
            (audioOutputBackOffCounts.get(this) || 0) === backOffCount &&
            (audioOutputCrashCounts.get(this) || 0) === crashCount &&
            wasResetByCloseOrResume();
        const previousDelayMs = readTeardownField(() => this.retryDelayMs);
        if (isSuperseded()) return;
        const retryDelayMs = nextBackoffDelayMs(previousDelayMs);
        const now = readMediaPerformanceNow();
        if (isSuperseded()) return;
        const retryAt = Number.isFinite(now) ? now + retryDelayMs : Infinity;
        const wasDelayResetOnly = () =>
            (audioOutputBackOffCounts.get(this) || 0) === backOffCount && wasResetByCloseOrResume();
        writeTeardownField(() => {
            this.retryDelayMs = retryDelayMs;
        });
        if (isSuperseded()) {
            if (
                wasDelayResetOnly() &&
                readTeardownField(() => this.retryDelayMs) === retryDelayMs &&
                wasDelayResetOnly()
            ) {
                writeTeardownField(() => {
                    this.retryDelayMs = 0;
                });
            }
            return;
        }
        writeTeardownField(() => {
            this.retryAt = retryAt;
        });
        if (isSuperseded()) {
            if (wasResetOnly() && readTeardownField(() => this.retryAt) === retryAt && wasResetOnly()) {
                writeTeardownField(() => {
                    this.retryAt = 0;
                });
            }
            return;
        }
        writeTeardownField(() => {
            this.failed = failed;
        });
        if (isSuperseded() && wasResetOnly()) {
            clearOwnedMediaField(this, "failed", failed, () => false, wasResetOnly);
        }
    }

    static base64ToArrayBuffer(base64) {
        return decodeBase64ToArrayBuffer(base64);
    }

    static convertPCM16LEToFloat32(pcmData) {
        const byteLength = readArrayBufferByteLength(pcmData);
        /** @type {Int16Array} */
        let inputArray;
        if (byteLength !== null) {
            const sampleCount = Math.floor(byteLength / 2);
            if (sampleCount <= 0) {
                return new Float32Array(0);
            }
            inputArray = new Int16Array(/** @type {ArrayBufferLike} */ (pcmData), 0, sampleCount);
        } else {
            inputArray = new Int16Array(pcmData);
        }
        const float32Array = new Float32Array(inputArray.length);
        for (let i = 0; i < inputArray.length; i++) {
            float32Array[i] = inputArray[i] / 32768;
        }
        return float32Array;
    }
}

/**
 * Safely reads `track.readyState`, returning `null` if the track is missing,
 * non-object, or its `readyState` getter throws.
 * @param {unknown} track
 * @returns {MediaStreamTrackState | null}
 */
function readTrackReadyState(track) {
    if (!track || typeof track !== "object") return null;
    try {
        return /** @type {MediaStreamTrack} */ (track).readyState ?? null;
    } catch {
        return null;
    }
}

/**
 * Reads and validates a MediaStream's track list (`getAudioTracks` or
 * `getVideoTracks`) once into a plain array of non-null track objects.
 * Throws TypeError if `stream` is not an object, lacks a callable
 * `methodName`, or `methodName()` does not return an array or iterable.
 * @param {MediaStream} stream
 * @param {"getAudioTracks" | "getVideoTracks"} methodName
 * @returns {MediaStreamTrack[]}
 */
function readStreamTracks(stream, methodName) {
    if (!stream || (typeof stream !== "object" && typeof stream !== "function")) {
        throw new TypeError(`Invalid media stream for ${formatMediaLabel(methodName)}()`);
    }
    const getTracks = stream[methodName];
    if (typeof getTracks !== "function") {
        throw new TypeError(`Media stream is missing ${formatMediaLabel(methodName)}()`);
    }
    /** @type {unknown} */
    const rawTracks = getTracks.call(stream);
    if (!rawTracks || typeof rawTracks !== "object") {
        throw new TypeError(`${formatMediaLabel(methodName)}() did not return a track list`);
    }
    /** @type {MediaStreamTrack[]} */
    const tracks = [];
    if (isArrayValue(rawTracks)) {
        const length = readArrayLength(rawTracks);
        if (length === null) {
            throw new TypeError(`${formatMediaLabel(methodName)}() returned an unreadable track array`);
        }
        for (let i = 0; i < length; i++) {
            const track = rawTracks[i];
            if (track && typeof track === "object") {
                tracks.push(track);
            }
        }
        return tracks;
    }
    const getIterator = /** @type {any} */ (rawTracks)[Symbol.iterator];
    if (typeof getIterator !== "function") {
        throw new TypeError(`${formatMediaLabel(methodName)}() did not return an iterable track list`);
    }
    const iterator = getIterator.call(rawTracks);
    if (!iterator || typeof iterator !== "object") {
        throw new TypeError(`${formatMediaLabel(methodName)}() returned an invalid track iterator`);
    }
    const next = iterator.next;
    if (typeof next !== "function") {
        throw new TypeError(`${formatMediaLabel(methodName)}() returned an invalid track iterator`);
    }
    while (true) {
        const step = next.call(iterator);
        if (!step || typeof step !== "object") {
            throw new TypeError(`${formatMediaLabel(methodName)}() returned an invalid track iterator result`);
        }
        if (step.done) break;
        const track = step.value;
        if (track && typeof track === "object") {
            tracks.push(track);
        }
    }
    return tracks;
}

/**
 * Reads stream tracks for non-fatal, best-effort inspection during setup
 * (such as re-attaching an existing microphone stream during WebRTC offer
 * creation), returning `[]` if the stream is missing, malformed, or throws.
 * @param {MediaStream | null | undefined} stream
 * @param {"getAudioTracks" | "getVideoTracks"} methodName
 * @param {string} label
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {MediaStreamTrack[]}
 */
function readStreamTracksSafe(stream, methodName, label, isStillOwned = null) {
    if (!stream) return [];
    try {
        return readStreamTracks(stream, methodName);
    } catch (error) {
        if (isOwnedForLog(isStillOwned)) {
            warnMediaQuietly(`Ignoring unreadable ${formatMediaLabel(label)} stream tracks:`, error);
        }
        return [];
    }
}

/**
 * Calls `listener(track)` when one of `tracks` ends without the app stopping
 * it: a device unplugged, access revoked, or the browser's own "Stop" button.
 * MediaStreamTrack.stop() doesn't fire "ended", so turning a source off
 * doesn't reach the listener.
 * @param {MediaStreamTrack[] | null | undefined} tracks
 * @param {(track: MediaStreamTrack) => void} listener
 */
function onTrackEnded(tracks, listener) {
    if (typeof listener !== "function") return;
    /** @type {unknown} */
    const list = tracks;
    if (!list || typeof list !== "object") return;
    /** @type {unknown[]} */
    let entries;
    if (isArrayValue(list)) {
        const length = readArrayLength(list);
        if (length === null) return;
        entries = copyArrayItems(list, length);
    } else {
        let iterator;
        let next;
        try {
            const getIterator = /** @type {any} */ (list)[Symbol.iterator];
            if (typeof getIterator !== "function") return;
            iterator = getIterator.call(list);
            if (!iterator || typeof iterator !== "object") return;
            next = iterator.next;
            if (typeof next !== "function") return;
        } catch {
            return;
        }
        entries = [];
        while (true) {
            let value;
            try {
                const step = next.call(iterator);
                if (!step || typeof step !== "object" || step.done) break;
                value = step.value;
            } catch {
                break;
            }
            entries.push(value);
        }
    }
    for (let i = 0; i < entries.length; i++) {
        const track = entries[i];
        if (!track || typeof track !== "object") continue;
        const addEventListener = /** @type {MediaStreamTrack} */ (track).addEventListener;
        if (typeof addEventListener === "function") {
            addEventListener.call(track, "ended", () => listener(/** @type {MediaStreamTrack} */ (track)));
        }
    }
}

/**
 * Stops every track on a MediaStream without letting one throwing track (or a
 * malformed stream) abort cleanup of sibling tracks or caller state.
 * @param {MediaStream | null | undefined} stream
 * @param {string} label
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function stopStreamTracks(stream, label, isStillOwned = null) {
    if (!stream) return;
    let owned = isOwnedForLog(isStillOwned);
    const checkOwned = isStillOwned
        ? () => {
              if (owned && !isOwnedForLog(isStillOwned)) {
                  owned = false;
              }
              return owned;
          }
        : null;
    let tracks;
    try {
        const getTracks = stream.getTracks;
        if (checkOwned) checkOwned();
        if (typeof getTracks !== "function") return;
        tracks = getTracks.call(stream);
        if (checkOwned) checkOwned();
    } catch (error) {
        if (!checkOwned || checkOwned()) {
            errorMediaQuietly(`Error reading ${formatMediaLabel(label)} stream tracks:`, error);
        }
        return;
    }
    if (!tracks || typeof tracks !== "object") return;
    let iterator;
    try {
        const getIterator = tracks[Symbol.iterator];
        if (checkOwned) checkOwned();
        if (typeof getIterator !== "function") return;
        iterator = getIterator.call(tracks);
        if (checkOwned) checkOwned();
    } catch (error) {
        if (!checkOwned || checkOwned()) {
            errorMediaQuietly(`Error iterating ${formatMediaLabel(label)} stream tracks:`, error);
        }
        return;
    }
    if (!iterator) return;
    let next;
    try {
        next = iterator.next;
        if (checkOwned) checkOwned();
        if (typeof next !== "function") return;
    } catch (error) {
        if (!checkOwned || checkOwned()) {
            errorMediaQuietly(`Error iterating ${formatMediaLabel(label)} stream tracks:`, error);
        }
        return;
    }
    while (true) {
        let track;
        try {
            const step = next.call(iterator);
            if (checkOwned) checkOwned();
            if (!step || typeof step !== "object") break;
            const done = step.done;
            if (checkOwned) checkOwned();
            if (done) break;
            track = step.value;
            if (checkOwned) checkOwned();
        } catch (error) {
            if (!checkOwned || checkOwned()) {
                errorMediaQuietly(`Error iterating ${formatMediaLabel(label)} stream tracks:`, error);
            }
            return;
        }
        if (!track || typeof track !== "object") continue;
        try {
            const stop = track.stop;
            if (checkOwned) checkOwned();
            if (typeof stop === "function") {
                stop.call(track);
                if (checkOwned) checkOwned();
            }
        } catch (error) {
            if (!checkOwned || checkOwned()) {
                errorMediaQuietly(`Error stopping ${formatMediaLabel(label)} track:`, error);
            }
        }
    }
}

// How often WebSocket mode sends buffered microphone audio and camera or
// screen frames, in ms. Below the minimums the app sends a frame per audio
// render quantum or a 1024 px JPEG every few ms; above the audio maximum the
// model hears the user late.
const AUDIO_INTERVAL_MS = { min: 20, max: 1000, fallback: 200 };
const VIDEO_INTERVAL_MS = { min: 100, max: 60000, fallback: 400 };
// The WebSocket microphone's capture rate, in samples per second.
const MIC_SAMPLE_RATE = 16000;

/**
 * Parses an interval typed in the settings. Blank, non-numeric, zero and
 * negative values give `fallback`; others are rounded into [min, max].
 * @param {unknown} value
 * @param {{min: number, max: number, fallback: number}} limits
 * @returns {number}
 */
function parseIntervalMs(value, { min, max, fallback }) {
    let ms;
    if (typeof value === "number") {
        ms = value;
    } else if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) return fallback;
        ms = Number(trimmed);
    } else {
        return fallback;
    }
    if (!Number.isFinite(ms) || ms <= 0) return fallback;
    return Math.min(max, Math.max(min, Math.round(ms)));
}

/**
 * Returns true if a value can be stored as a WeakSet/WeakMap key.
 * @param {unknown} value
 * @returns {value is object}
 */
function isWeakKey(value) {
    return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * Reads an instance field once and classifies it relative to an expected value.
 * @param {() => unknown} read
 * @param {unknown} expected
 * @returns {"match" | "empty" | "replaced" | "unreadable"}
 */
function readOwnedFieldState(read, expected) {
    try {
        const current = read();
        if (current === expected) return "match";
        return current ? "replaced" : "empty";
    } catch {
        return "unreadable";
    }
}

/**
 * Tracks audio-input resources already released by disconnectMicrophone() or
 * _releaseConnectResources() so a superseded connectMicrophone() still releases
 * local handles that disconnectMicrophone() could not read (e.g. direct
 * generation bump, throwing getter, or non-storing setter) without double-
 * releasing them on the normal disconnectMicrophone() path.
 * @type {WeakSet<object>}
 */
const releasedAudioInputResources = new WeakSet();

/**
 * Counts prototype disconnectMicrophone() runs per LiveAudioInputManager so a
 * superseded connectMicrophone() can tell a direct generation bump apart from
 * a disconnectMicrophone() that already cleared unreadable slots (which a newer
 * connect may now own).
 * @type {WeakMap<object, number>}
 */
const audioInputDisconnectCounts = new WeakMap();

/**
 * Counts synthetic audioInputDisconnectCounts bumps made by
 * runAudioInputMethod() for non-delegating `disconnectMicrophone` overrides so
 * delegation checks only report true when
 * LiveAudioInputManager.prototype.disconnectMicrophone itself actually ran.
 * @type {WeakMap<object, number>}
 */
const audioInputSyntheticDisconnectCounts = new WeakMap();

/**
 * Returns the count of non-synthetic disconnectMicrophone bumps on a
 * LiveAudioInputManager so `runAudioInputMethod(manager, "disconnectMicrophone", ...)`
 * predicates still fall back to `LiveAudioInputManager.prototype.disconnectMicrophone`
 * after an inner synthetic disconnect bump while skipping fallback when a real
 * disconnect ran.
 * @param {object} manager
 * @returns {number}
 */
function readAudioInputRealDisconnectCount(manager) {
    return (audioInputDisconnectCounts.get(manager) || 0) - (audioInputSyntheticDisconnectCounts.get(manager) || 0);
}

/**
 * Counts connectMicrophone() entries per LiveAudioInputManager so stale
 * connect/ended paths detect a replacement connectMicrophone() even if
 * `disconnectMicrophone` is overridden or `this.generation` is non-writable.
 * @type {WeakMap<object, number>}
 */
const audioInputConnectCounts = new WeakMap();

/**
 * Counts updateAudioInterval() entries per LiveAudioInputManager so a
 * re-entrant updateAudioInterval() supersedes an outer call cleanly.
 * @type {WeakMap<object, number>}
 */
const audioInputUpdateIntervalCounts = new WeakMap();

/**
 * Counts recordChunk() entries per LiveAudioInputManager so a re-entrant
 * recordChunk() inside `pcmData` or element/codec getters supersedes an outer
 * call cleanly instead of duplicating audio or wiping newer samples.
 * @type {WeakMap<object, number>}
 */
const audioInputRecordChunkCounts = new WeakMap();

/**
 * Counts _releaseConnectResources() runs per LiveAudioInputManager so
 * runAudioInputMethod() does not invoke prototype._releaseConnectResources a
 * second time when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const audioInputReleaseConnectCounts = new WeakMap();

/**
 * Counts _closeAudioContext() runs per AudioContext on LiveAudioInputManager
 * so _releaseConnectResources() and disconnectMicrophone() do not invoke
 * closeAudioContext() a second time when a throwing override already delegated
 * to prototype._closeAudioContext for that context.
 * @type {WeakMap<object, number>}
 */
const audioInputContextCloseCounts = new WeakMap();

/**
 * Counts _closeAudioContext() runs per LiveAudioInputManager so a null-context
 * getter that already delegated to prototype._closeAudioContext does not run a
 * stale returned handler.
 * @type {WeakMap<object, number>}
 */
const audioInputCloseContextCalls = new WeakMap();

/**
 * Records the latest non-null interval cleared by prototype
 * disconnectMicrophone() alongside the disconnect count at which it was
 * cleared, so connectMicrophone() can avoid double-clearing an interval that
 * disconnectMicrophone() already stopped while still clearing leaked intervals
 * when disconnectMicrophone() saw null/unreadable `this.interval`.
 * @type {WeakMap<object, { count: number, interval: unknown }>}
 */
const audioInputClearedIntervals = new WeakMap();

/**
 * Runs a LiveAudioInputManager teardown helper in isolation, falling back to
 * the prototype method if the property getter throws, is not a function, or
 * throws during execution (without double-running when the prototype itself
 * ran). Aborts before invoking the method or prototype fallback if a
 * re-entrant connectMicrophone()/disconnectMicrophone() changes lifecycle
 * ownership (or `shouldRun()` returns false), or if `_releaseConnectResources`
 * already delegated to the prototype.
 * @param {LiveAudioInputManager} manager
 * @param {"_releaseConnectResources" | "disconnectMicrophone"} methodName
 * @param {{ args?: any[], shouldRun?: (() => boolean) | null, onSuperseded?: (() => void) | null }} [options]
 * @returns {boolean}
 */
function runAudioInputMethod(manager, methodName, options = {}) {
    const { args = [], shouldRun = null, onSuperseded = null } = options;
    if (shouldRun && !shouldRun()) {
        if (typeof onSuperseded === "function") onSuperseded();
        return false;
    }
    const fallback = /** @type {(...a: any[]) => any} */ (LiveAudioInputManager.prototype[methodName]);
    const beforeConnectCount = audioInputConnectCounts.get(manager) || 0;
    const beforeDisconnectCount = audioInputDisconnectCounts.get(manager) || 0;
    const beforeSyntheticDisconnectCount = audioInputSyntheticDisconnectCounts.get(manager) || 0;
    const beforeReleaseCount = audioInputReleaseConnectCounts.get(manager) || 0;
    const otherLifecycleChanged = () =>
        (audioInputConnectCounts.get(manager) || 0) !== beforeConnectCount ||
        (methodName !== "disconnectMicrophone" &&
            (audioInputDisconnectCounts.get(manager) || 0) !== beforeDisconnectCount);
    const lifecycleChanged = () =>
        otherLifecycleChanged() ||
        (audioInputDisconnectCounts.get(manager) || 0) !== beforeDisconnectCount;
    const delegatedToPrototype = () =>
        methodName === "_releaseConnectResources"
            ? (audioInputReleaseConnectCounts.get(manager) || 0) !== beforeReleaseCount
            : methodName === "disconnectMicrophone" &&
              (audioInputDisconnectCounts.get(manager) || 0) - beforeDisconnectCount >
                  (audioInputSyntheticDisconnectCounts.get(manager) || 0) - beforeSyntheticDisconnectCount;
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (manager[methodName]);
        if (lifecycleChanged() || delegatedToPrototype() || (shouldRun && !shouldRun())) {
            if (typeof onSuperseded === "function") onSuperseded();
            return false;
        }
        if (typeof method !== "function") {
            throw new TypeError(`${methodName} is not a function`);
        }
        called = method;
        /** @type {(...a: any[]) => any} */ (method).apply(manager, args);
        if (delegatedToPrototype()) {
            return true;
        }
        if ((shouldRun ? lifecycleChanged() : otherLifecycleChanged()) || (shouldRun && !shouldRun())) {
            if (typeof onSuperseded === "function") onSuperseded();
            return false;
        }
        if (
            methodName === "disconnectMicrophone" &&
            (audioInputDisconnectCounts.get(manager) || 0) === beforeDisconnectCount
        ) {
            audioInputDisconnectCounts.set(manager, beforeDisconnectCount + 1);
            audioInputSyntheticDisconnectCounts.set(
                manager,
                (audioInputSyntheticDisconnectCounts.get(manager) || 0) + 1
            );
        }
        return true;
    } catch {
        if (otherLifecycleChanged() || delegatedToPrototype() || (shouldRun && !shouldRun())) {
            if (
                typeof onSuperseded === "function" &&
                (called === null || otherLifecycleChanged() || !delegatedToPrototype())
            ) {
                onSuperseded();
            }
            return false;
        }
        if (called !== fallback && typeof fallback === "function") {
            try {
                fallback.apply(manager, args);
                return true;
            } catch {
                // Best effort; never let audio input cleanup throw.
            }
        }
        return false;
    }
}

/**
 * Tracks the active ownership predicate while runAudioInputCloseContext()
 * invokes `_closeAudioContext()` so the prototype method can suppress stale
 * close error logs without adding extra arguments to user overrides.
 * @type {WeakMap<object, (() => boolean) | null>}
 */
const audioInputActiveCloseOwnership = new WeakMap();

/**
 * Tracks the active ownership predicate while connectMicrophone() invokes
 * `_releaseConnectResources()` so the prototype method can suppress stale
 * teardown logs without altering override arguments.
 * @type {WeakMap<object, (() => boolean) | null>}
 */
const audioInputActiveReleaseOwnership = new WeakMap();

/**
 * Runs LiveAudioInputManager._closeAudioContext(audioContext) in isolation,
 * falling back to closeAudioContext() if the property getter throws, is not a
 * function, or an override throws without having delegated to
 * LiveAudioInputManager.prototype._closeAudioContext for `audioContext`.
 * @param {LiveAudioInputManager} manager
 * @param {AudioContext | null} audioContext
 * @param {(() => boolean) | null} [shouldRun]
 * @param {(() => boolean) | null} [isStillOwned]
 */
function runAudioInputCloseContext(manager, audioContext, shouldRun = null, isStillOwned = null) {
    if (shouldRun && !shouldRun()) return;
    const fallback = LiveAudioInputManager.prototype._closeAudioContext;
    const trackContext = isWeakKey(audioContext);
    const beforeContextCount = trackContext ? audioInputContextCloseCounts.get(audioContext) || 0 : 0;
    const beforeManagerCount = audioInputCloseContextCalls.get(manager) || 0;
    const delegatedForContext = () =>
        trackContext
            ? (audioInputContextCloseCounts.get(audioContext) || 0) !== beforeContextCount
            : (audioInputCloseContextCalls.get(manager) || 0) !== beforeManagerCount;
    const trackManager = isWeakKey(manager);
    const hadPreviousOwnership = trackManager && audioInputActiveCloseOwnership.has(manager);
    const previousOwnership = hadPreviousOwnership ? audioInputActiveCloseOwnership.get(manager) || null : null;
    let owned = isOwnedForLog(isStillOwned);
    const checkOwned = isStillOwned
        ? () => {
              if (owned && !isOwnedForLog(isStillOwned)) {
                  owned = false;
              }
              return owned;
          }
        : null;
    if (trackManager) {
        audioInputActiveCloseOwnership.set(manager, checkOwned);
    }
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (manager._closeAudioContext);
        if (checkOwned) checkOwned();
        if (delegatedForContext() || (shouldRun && !shouldRun())) return;
        if (typeof method !== "function") {
            throw new TypeError("_closeAudioContext is not a function");
        }
        called = method;
        method.call(manager, audioContext);
    } catch {
        if (checkOwned) checkOwned();
        if (called !== fallback && !delegatedForContext() && (!shouldRun || shouldRun())) {
            closeAudioContext(audioContext, "Error closing microphone audio context", checkOwned);
        }
    } finally {
        if (trackManager) {
            if (hadPreviousOwnership) {
                audioInputActiveCloseOwnership.set(manager, previousOwnership);
            } else {
                audioInputActiveCloseOwnership.delete(manager);
            }
        }
    }
}

class LiveAudioInputManager {
    constructor() {
        this.audioContext = null;
        this.processor = null;
        this.pcmData = [];
        this.generation = 0;

        this.deviceId = null;

        this.interval = null;
        this.stream = null;
        this.intervalMs = 1000;

        /** @type {(b64AudioData: string) => void} */
        this.onNewAudioRecordingChunk = () => {
            logMediaQuietly("New audio recording ");
        };
        // Called when the microphone stops on its own (unplugged, access revoked).
        this.onMicrophoneEnded = () => {};
        // Called when the capture worklet throws and stops sending audio.
        this.onMicrophoneFailed = () => {};
    }

    // Update the audio interval in milliseconds (based on user input)
    async updateAudioInterval(interval) {
        const updateCount = (audioInputUpdateIntervalCounts.get(this) || 0) + 1;
        audioInputUpdateIntervalCounts.set(this, updateCount);
        const connectCountBefore = audioInputConnectCounts.get(this) || 0;
        const disconnectCountBefore = audioInputDisconnectCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (!supersededByGeneration && isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isBeforeCallOwned = () =>
            (audioInputUpdateIntervalCounts.get(this) || 0) === updateCount &&
            (audioInputConnectCounts.get(this) || 0) === connectCountBefore &&
            (audioInputDisconnectCounts.get(this) || 0) === disconnectCountBefore &&
            !isGenerationSuperseded();
        this.intervalMs = parseIntervalMs(interval, AUDIO_INTERVAL_MS);
        if (!isBeforeCallOwned()) return;
        const connectMicrophone = this.connectMicrophone;
        if (!isBeforeCallOwned()) return;
        const pending = connectMicrophone.call(this);
        const delegatedToConnect = (audioInputConnectCounts.get(this) || 0) === connectCountBefore + 1;
        const expectedDisconnectCount = delegatedToConnect
            ? audioInputDisconnectCounts.get(this) || 0
            : disconnectCountBefore;
        if (delegatedToConnect) {
            isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        }
        const isUpdateOwned = () =>
            (audioInputUpdateIntervalCounts.get(this) || 0) === updateCount &&
            (audioInputConnectCounts.get(this) || 0) ===
                (delegatedToConnect ? connectCountBefore + 1 : connectCountBefore) &&
            (audioInputDisconnectCounts.get(this) || 0) === expectedDisconnectCount &&
            !isGenerationSuperseded();
        await awaitOwnedMediaValue(pending, isUpdateOwned, { fallbackNativePromise: true });
    }

    async connectMicrophone() {
        const connectCount = (audioInputConnectCounts.get(this) || 0) + 1;
        audioInputConnectCounts.set(this, connectCount);
        const disconnectCountBeforeEntry = audioInputDisconnectCounts.get(this) || 0;
        const realDisconnectCountBeforeEntry = readAudioInputRealDisconnectCount(this);
        let entryDisconnectSuperseded = false;
        // Release any active mic/interval and bump generation to abandon a
        // connect still in flight.
        runAudioInputMethod(this, "disconnectMicrophone", {
            shouldRun: () =>
                (audioInputConnectCounts.get(this) || 0) === connectCount &&
                readAudioInputRealDisconnectCount(this) === realDisconnectCountBeforeEntry,
            onSuperseded: () => {
                entryDisconnectSuperseded = true;
            },
        });
        const disconnectCount = audioInputDisconnectCounts.get(this) || 0;
        const isReplacedByNewerConnect = () => (audioInputConnectCounts.get(this) || 0) !== connectCount;
        if (
            entryDisconnectSuperseded ||
            isReplacedByNewerConnect() ||
            disconnectCount > disconnectCountBeforeEntry + 1
        ) {
            return;
        }
        const isDisconnected = () =>
            (audioInputDisconnectCounts.get(this) || 0) !== disconnectCount || isReplacedByNewerConnect();
        const generation = this.generation;
        if (isDisconnected()) return;
        const generationHadOwnData = hasOwnDataProperty(this, "generation");
        /** @returns {{ ok: true, value: number } | { ok: false, error: unknown }} */
        const readGeneration = () => {
            try {
                return { ok: true, value: this.generation };
            } catch (error) {
                return { ok: false, error };
            }
        };
        let supersededByGeneration = false;
        const isDataGenerationChanged = () => {
            if (!supersededByGeneration && isOwnDataFieldChanged(this, "generation", generation, generationHadOwnData)) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isConnectSuperseded = () => isDisconnected() || isDataGenerationChanged();
        const observeGenerationSuperseded = () => {
            if (isConnectSuperseded()) return true;
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                return true;
            }
            return false;
        };
        const isGenerationOwned = () => {
            if (isConnectSuperseded()) return false;
            let currentGeneration;
            try {
                currentGeneration = this.generation;
            } catch {
                return false;
            }
            if (!isSameMediaGeneration(generation, currentGeneration)) {
                supersededByGeneration = true;
                return false;
            }
            return !isConnectSuperseded();
        };
        const AudioContextCtor = getAudioContextConstructor();
        if (isConnectSuperseded()) return;
        if (!AudioContextCtor) {
            throw new Error("AudioContext is not supported in this browser");
        }
        const audioContext = new AudioContextCtor({
            sampleRate: MIC_SAMPLE_RATE,
        });
        /** @type {MediaStream | null} */
        let stream = null;
        /** @type {AudioWorkletNode | null} */
        let createdProcessor = null;
        let audioContextAttempted = false;
        let streamAttempted = false;
        let processorAttempted = false;
        /** @param {(() => boolean) | null} [isStillOwned] */
        const disconnectLocalProcessor = (isStillOwned = null) => {
            if (!createdProcessor) return;
            if (isWeakKey(createdProcessor)) {
                if (releasedAudioInputResources.has(createdProcessor)) return;
                releasedAudioInputResources.add(createdProcessor);
            }
            try {
                const port = createdProcessor.port;
                if (port) port.onmessage = null;
            } catch (error) {
                if (isOwnedForLog(isStillOwned)) {
                    errorMediaQuietly("Error clearing microphone processor message handler", error);
                }
            }
            try {
                const disconnect = /** @type {unknown} */ (createdProcessor.disconnect);
                if (typeof disconnect === "function") {
                    disconnect.call(createdProcessor);
                }
            } catch (error) {
                if (isOwnedForLog(isStillOwned)) {
                    errorMediaQuietly("Error disconnecting microphone processor", error);
                }
            }
        };
        const releaseLocalResources = (targetContext, targetStream, options) => {
            const connectBeforeRelease = audioInputConnectCounts.get(this) || 0;
            const disconnectBeforeRelease = audioInputDisconnectCounts.get(this) || 0;
            const isReleaseDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
            let supersededByReleaseGeneration = false;
            const isReleaseGenerationSuperseded = () => {
                if (isReleaseDataGenerationChanged()) {
                    supersededByReleaseGeneration = true;
                }
                return supersededByReleaseGeneration;
            };
            const releaseLifecycleChanged = () =>
                (audioInputConnectCounts.get(this) || 0) !== connectBeforeRelease ||
                (audioInputDisconnectCounts.get(this) || 0) !== disconnectBeforeRelease ||
                isReleaseGenerationSuperseded();
            const isReleaseOwned = () => !releaseLifecycleChanged();
            const trackSelf = isWeakKey(this);
            const hadPreviousReleaseOwnership = trackSelf && audioInputActiveReleaseOwnership.has(this);
            const previousReleaseOwnership = hadPreviousReleaseOwnership
                ? audioInputActiveReleaseOwnership.get(this) || null
                : null;
            if (trackSelf) {
                audioInputActiveReleaseOwnership.set(this, isReleaseOwned);
            }
            let called;
            try {
                called = runAudioInputMethod(this, "_releaseConnectResources", {
                    args: [targetContext, targetStream, options],
                    shouldRun: () => !releaseLifecycleChanged(),
                });
            } finally {
                if (trackSelf) {
                    if (hadPreviousReleaseOwnership) {
                        audioInputActiveReleaseOwnership.set(this, previousReleaseOwnership);
                    } else {
                        audioInputActiveReleaseOwnership.delete(this);
                    }
                }
            }
            const needContext = Boolean(
                targetContext && (!isWeakKey(targetContext) || !releasedAudioInputResources.has(targetContext))
            );
            const needStream = Boolean(
                targetStream && (!isWeakKey(targetStream) || !releasedAudioInputResources.has(targetStream))
            );
            if (!called && (needContext || needStream)) {
                if (needStream) {
                    if (isWeakKey(targetStream)) releasedAudioInputResources.add(targetStream);
                    stopStreamTracks(targetStream, "microphone", isReleaseOwned);
                    if (!releaseLifecycleChanged() && options && options.clearStreamField) {
                        writeTeardownField(() => {
                            this.stream = null;
                        });
                        releaseLifecycleChanged();
                    }
                }
                if (needContext) {
                    if (!releaseLifecycleChanged() && options && options.clearAudioContextField) {
                        writeTeardownField(() => {
                            this.audioContext = null;
                        });
                        releaseLifecycleChanged();
                    }
                    if (isWeakKey(targetContext)) releasedAudioInputResources.add(targetContext);
                    closeAudioContext(targetContext, "Error closing microphone audio context", isReleaseOwned);
                }
            }
        };
        /**
         * Releases this connect's resources if generation changed without
         * disconnectMicrophone() clearing them (e.g. direct generation bump),
         * or if disconnectMicrophone() could not read them (e.g. throwing
         * getter or non-storing setter).
         */
        const releaseIfStillOwned = () => {
            const procState =
                !isReplacedByNewerConnect() && createdProcessor
                    ? readOwnedFieldState(() => this.processor, createdProcessor)
                    : "empty";
            const ctxState = !isReplacedByNewerConnect()
                ? readOwnedFieldState(() => this.audioContext, audioContext)
                : "empty";
            const streamState =
                !isReplacedByNewerConnect() && stream ? readOwnedFieldState(() => this.stream, stream) : "empty";
            const disconnectedSince = (audioInputDisconnectCounts.get(this) || 0) !== disconnectCount;
            const peerReplaced = procState === "replaced" || ctxState === "replaced" || streamState === "replaced";

            if (createdProcessor) {
                if (
                    !isReplacedByNewerConnect() &&
                    (procState === "match" ||
                        (processorAttempted && procState === "unreadable" && !disconnectedSince && !peerReplaced))
                ) {
                    writeTeardownField(() => {
                        this.processor = null;
                    });
                }
                if (
                    procState === "match" ||
                    !isWeakKey(createdProcessor) ||
                    !releasedAudioInputResources.has(createdProcessor)
                ) {
                    disconnectLocalProcessor(() => false);
                }
            }
            const canClearFields = !isReplacedByNewerConnect();
            const clearContextField =
                canClearFields &&
                (ctxState === "match" ||
                    (audioContextAttempted && ctxState === "unreadable" && !disconnectedSince && !peerReplaced));
            const clearStreamField =
                canClearFields &&
                (streamState === "match" ||
                    (streamAttempted && streamState === "unreadable" && !disconnectedSince && !peerReplaced));
            const releaseContext =
                clearContextField || !isWeakKey(audioContext) || !releasedAudioInputResources.has(audioContext)
                    ? audioContext
                    : null;
            const releaseStream =
                stream && (clearStreamField || !isWeakKey(stream) || !releasedAudioInputResources.has(stream))
                    ? stream
                    : null;
            if (releaseContext || releaseStream) {
                releaseLocalResources(releaseContext, releaseStream, {
                    clearAudioContextField: clearContextField,
                    clearStreamField,
                    audioContextState: ctxState,
                    streamState,
                });
            }
        };
        /**
         * Cleans up this connect's resources on failure. Calls
         * disconnectMicrophone() when this connect still owns the instance,
         * and releases any remaining local resources disconnectMicrophone()
         * could not see (e.g. throwing getters, silent setters, or override).
         * @param {boolean} isCurrentGeneration
         * @param {{ onSuperseded?: (() => void) | null } | null} [options]
         */
        const cleanupOnFailure = (isCurrentGeneration, options = null) => {
            const onSuperseded =
                options && typeof options.onSuperseded === "function" ? options.onSuperseded : null;
            const disconnectBeforeCleanup = audioInputDisconnectCounts.get(this) || 0;
            const realDisconnectBeforeCleanup = readAudioInputRealDisconnectCount(this);
            const connectBeforeCleanup = audioInputConnectCounts.get(this) || 0;
            const cleanupLifecycleChanged = () =>
                (audioInputDisconnectCounts.get(this) || 0) !== disconnectBeforeCleanup ||
                (audioInputConnectCounts.get(this) || 0) !== connectBeforeCleanup;
            const canRunCleanupDisconnect = () =>
                readAudioInputRealDisconnectCount(this) === realDisconnectBeforeCleanup &&
                (audioInputConnectCounts.get(this) || 0) === connectBeforeCleanup &&
                !isDataGenerationChanged();
            const disconnectedBefore = disconnectBeforeCleanup !== disconnectCount;
            const ctxState = readOwnedFieldState(() => this.audioContext, audioContext);
            isDataGenerationChanged();
            const streamState = stream ? readOwnedFieldState(() => this.stream, stream) : "empty";
            isDataGenerationChanged();
            const procState = createdProcessor ? readOwnedFieldState(() => this.processor, createdProcessor) : "empty";
            isDataGenerationChanged();
            const ownsAudioContext = ctxState === "match";
            const ownsStream = Boolean(stream && streamState === "match");
            const ownsProcessor = Boolean(createdProcessor && procState === "match");
            const peerReplaced = ctxState === "replaced" || streamState === "replaced" || procState === "replaced";
            let ownedByDisconnect = false;
            if (cleanupLifecycleChanged() || isDataGenerationChanged()) {
                if (onSuperseded) onSuperseded();
            } else if (isCurrentGeneration || ownsAudioContext || ownsStream || ownsProcessor) {
                ownedByDisconnect = runAudioInputMethod(this, "disconnectMicrophone", {
                    shouldRun: canRunCleanupDisconnect,
                    onSuperseded,
                });
            }
            const disconnectAfterOwnDisconnect = audioInputDisconnectCounts.get(this) || 0;
            const connectReplacedDuringCleanup = (audioInputConnectCounts.get(this) || 0) !== connectBeforeCleanup;
            const isFailureProcessorLogOwned = () =>
                !disconnectedBefore &&
                !isReplacedByNewerConnect() &&
                !connectReplacedDuringCleanup &&
                (ownedByDisconnect
                    ? disconnectAfterOwnDisconnect === disconnectBeforeCleanup + 1 &&
                      (audioInputDisconnectCounts.get(this) || 0) === disconnectAfterOwnDisconnect
                    : !cleanupLifecycleChanged() && !isDataGenerationChanged());
            if (
                createdProcessor &&
                !(
                    ownedByDisconnect &&
                    ownsProcessor &&
                    isWeakKey(createdProcessor) &&
                    releasedAudioInputResources.has(createdProcessor)
                )
            ) {
                if (
                    !connectReplacedDuringCleanup &&
                    (ownedByDisconnect || (!cleanupLifecycleChanged() && !isDataGenerationChanged())) &&
                    (procState === "match" ||
                        (processorAttempted && procState === "unreadable" && !disconnectedBefore && !peerReplaced))
                ) {
                    writeTeardownField(() => {
                        this.processor = null;
                    });
                }
                disconnectLocalProcessor(isFailureProcessorLogOwned);
            }
            const clearContextField =
                !ownedByDisconnect &&
                !cleanupLifecycleChanged() &&
                !isDataGenerationChanged() &&
                (ctxState === "match" ||
                    (audioContextAttempted && ctxState === "unreadable" && !disconnectedBefore && !peerReplaced));
            const clearStreamField =
                !ownedByDisconnect &&
                !cleanupLifecycleChanged() &&
                !isDataGenerationChanged() &&
                (streamState === "match" ||
                    (streamAttempted && streamState === "unreadable" && !disconnectedBefore && !peerReplaced));
            const remainingContext =
                ownedByDisconnect &&
                ownsAudioContext &&
                isWeakKey(audioContext) &&
                releasedAudioInputResources.has(audioContext)
                    ? null
                    : audioContext;
            const remainingStream =
                ownedByDisconnect && ownsStream && isWeakKey(stream) && releasedAudioInputResources.has(stream)
                    ? null
                    : stream;
            if (remainingContext || remainingStream) {
                releaseLocalResources(remainingContext, remainingStream, {
                    clearAudioContextField: clearContextField,
                    clearStreamField,
                    audioContextState: ctxState,
                    streamState,
                });
            }
        };
        // Held before getUserMedia() so disconnectMicrophone() while the
        // permission prompt is open closes it right away. Re-check ownership
        // first: a re-entrant connectMicrophone()/disconnectMicrophone() inside
        // AudioContext construction may already own this.audioContext.
        if (isConnectSuperseded()) {
            releaseLocalResources(audioContext, null, {
                clearAudioContextField: false,
                clearStreamField: false,
                audioContextState: "empty",
            });
            return;
        }
        /**
         * Releases this connect's audioContext (and optional unstored stream)
         * after re-checking WeakMap ownership so a re-entrant replacement
         * connectMicrophone() inside this.audioContext getter is never wiped.
         * @param {MediaStream | null} targetStream
         * @returns {boolean} True when this connect has been disconnected or replaced.
         */
        const releasePreStreamResources = (targetStream) => {
            const ctxState = !isReplacedByNewerConnect()
                ? readOwnedFieldState(() => this.audioContext, audioContext)
                : "empty";
            const disconnectedSince = isDisconnected();
            releaseLocalResources(audioContext, targetStream, {
                clearAudioContextField:
                    !isReplacedByNewerConnect() &&
                    (ctxState === "match" || (ctxState === "unreadable" && !disconnectedSince)),
                clearStreamField: false,
                audioContextState: ctxState,
            });
            return disconnectedSince;
        };
        try {
            audioContextAttempted = true;
            this.audioContext = audioContext;
        } catch (error) {
            isDataGenerationChanged();
            const disconnectedSince = releasePreStreamResources(null);
            if (disconnectedSince || isDataGenerationChanged()) return;
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                return;
            }
            throw error;
        }
        if (isConnectSuperseded()) {
            releasePreStreamResources(null);
            return;
        }

        let constraints = {
            audio: {
                channelCount: 1,
                sampleRate: MIC_SAMPLE_RATE,
            },
        };

        let streamPromise;
        try {
            const deviceId = this.deviceId;
            if (isConnectSuperseded()) {
                releasePreStreamResources(null);
                return;
            }
            if (deviceId) {
                constraints.audio.deviceId = { exact: deviceId };
            }
            const nav = navigator;
            if (isConnectSuperseded()) {
                releasePreStreamResources(null);
                return;
            }
            const mediaDevices = nav.mediaDevices;
            if (isConnectSuperseded()) {
                releasePreStreamResources(null);
                return;
            }
            const getUserMedia = mediaDevices.getUserMedia;
            if (isConnectSuperseded()) {
                releasePreStreamResources(null);
                return;
            }
            streamPromise = getUserMedia.call(mediaDevices, constraints);
            const streamResult = await awaitOwnedMediaValue(
                streamPromise,
                () => !isDisconnected() && !isDataGenerationChanged(),
                {
                    fallbackNativePromise: true,
                    observeSuperseded: observeGenerationSuperseded,
                    onSupersededValue: (lateStream) => {
                        if (!lateStream) return;
                        if (isWeakKey(lateStream)) {
                            if (releasedAudioInputResources.has(lateStream)) return;
                            releasedAudioInputResources.add(lateStream);
                        }
                        stopStreamTracks(
                            /** @type {MediaStream} */ (lateStream),
                            "microphone",
                            () => false
                        );
                    },
                }
            );
            if (streamResult.superseded) {
                releasePreStreamResources(null);
                return;
            }
            stream = /** @type {MediaStream} */ (streamResult.value);
        } catch (error) {
            isDataGenerationChanged();
            const hasStreamPromise =
                Boolean(streamPromise) && (typeof streamPromise === "object" || typeof streamPromise === "function");
            if (hasStreamPromise) {
                observeGenerationSuperseded();
            }
            suppressNativePromiseRejection(streamPromise, observeGenerationSuperseded);
            const disconnectedSince = releasePreStreamResources(null);
            // A refusal for a connect that was superseded while the prompt was
            // open isn't reported: the caller would turn off the newer mic.
            if (disconnectedSince || isConnectSuperseded()) return;
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                return;
            }
            throw error;
        }
        if (isConnectSuperseded()) {
            releasePreStreamResources(stream);
            return;
        }
        const genAfterMic = readGeneration();
        if (!genAfterMic.ok) {
            const disconnectedSince = releasePreStreamResources(stream);
            if (disconnectedSince || isConnectSuperseded()) return;
            throw genAfterMic.error;
        }
        if (!isSameMediaGeneration(generation, genAfterMic.value) || isConnectSuperseded()) {
            supersededByGeneration = true;
            releasePreStreamResources(stream);
            return;
        }
        // Held before the worklet module loads, so a disconnectMicrophone()
        // during the load releases the mic at once, not when the load ends.
        try {
            streamAttempted = true;
            this.stream = stream;
        } catch (error) {
            isDataGenerationChanged();
            const ctxState = !isReplacedByNewerConnect()
                ? readOwnedFieldState(() => this.audioContext, audioContext)
                : "empty";
            const streamState = !isReplacedByNewerConnect()
                ? readOwnedFieldState(() => this.stream, stream)
                : "empty";
            const disconnectedSince = isDisconnected();
            const peerReplaced = ctxState === "replaced" || streamState === "replaced";
            const canClearFields = !isReplacedByNewerConnect();
            releaseLocalResources(audioContext, stream, {
                clearAudioContextField:
                    canClearFields &&
                    (ctxState === "match" || (ctxState === "unreadable" && !disconnectedSince && !peerReplaced)),
                clearStreamField:
                    canClearFields &&
                    (streamState === "match" || (streamState === "unreadable" && !disconnectedSince && !peerReplaced)),
                audioContextState: ctxState,
                streamState,
            });
            if (disconnectedSince || isConnectSuperseded()) return;
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                return;
            }
            throw error;
        }
        if (isConnectSuperseded()) {
            releaseIfStillOwned();
            return;
        }
        const genAfterStream = readGeneration();
        if (!genAfterStream.ok) {
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            cleanupOnFailure(false);
            throw genAfterStream.error;
        }
        if (!isSameMediaGeneration(generation, genAfterStream.value) || isConnectSuperseded()) {
            supersededByGeneration = true;
            releaseIfStillOwned();
            return;
        }
        const stateAfterStream = readAudioContextState(audioContext);
        if (isConnectSuperseded()) {
            releaseIfStillOwned();
            return;
        }
        if (stateAfterStream === "closed") {
            cleanupOnFailure(true);
            throw new Error("Audio context closed during initialization");
        }
        const finishEndedTrack = () => {
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const genBeforeEnded = readGeneration();
            if (!genBeforeEnded.ok) {
                if (isConnectSuperseded()) {
                    releaseIfStillOwned();
                    return;
                }
                cleanupOnFailure(false);
                throw genBeforeEnded.error;
            }
            if (!isSameMediaGeneration(generation, genBeforeEnded.value) || isConnectSuperseded()) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            let endedCleanupSuperseded = false;
            cleanupOnFailure(true, {
                onSuperseded: () => {
                    endedCleanupSuperseded = true;
                },
            });
            const endedDisconnectCount = audioInputDisconnectCounts.get(this) || 0;
            const isEndedDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
            let endedSupersededByGeneration = false;
            const isEndedGenerationSuperseded = () => {
                if (!endedSupersededByGeneration && isEndedDataGenerationChanged()) {
                    endedSupersededByGeneration = true;
                }
                return endedSupersededByGeneration;
            };
            const isEndedOwned = () =>
                !endedCleanupSuperseded &&
                endedDisconnectCount <= disconnectCount + 1 &&
                (audioInputDisconnectCounts.get(this) || 0) === endedDisconnectCount &&
                (audioInputConnectCounts.get(this) || 0) === connectCount &&
                !isEndedGenerationSuperseded();
            invokeMediaCallbackIf(this, "onMicrophoneEnded", isEndedOwned);
        };
        // A track that ended before we attach won't fire "ended"; tear down
        // before loading the worklet or starting the interval and report it
        // like a later unplug.
        let endedBeforeAttach = false;
        try {
            const initialTracks = readStreamTracks(stream, "getAudioTracks");
            if (!isConnectSuperseded()) {
                for (const track of initialTracks) {
                    if (readTrackReadyState(track) === "ended") {
                        endedBeforeAttach = true;
                        break;
                    }
                    if (isConnectSuperseded()) {
                        break;
                    }
                }
            }
        } catch (error) {
            isDataGenerationChanged();
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            cleanupOnFailure(gen.ok);
            throw error;
        }
        if (isConnectSuperseded()) {
            releaseIfStillOwned();
            return;
        }
        if (endedBeforeAttach) {
            finishEndedTrack();
            return;
        }
        let addModulePromise;
        try {
            const audioWorklet = audioContext.audioWorklet;
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const addModule = audioWorklet.addModule;
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            addModulePromise = addModule.call(audioWorklet, "/frontend/input-processor.js");
            const addModuleResult = await awaitOwnedMediaValue(
                addModulePromise,
                () => !isConnectSuperseded(),
                {
                    fallbackNativePromise: true,
                    observeSuperseded: observeGenerationSuperseded,
                }
            );
            if (addModuleResult.superseded) {
                releaseIfStillOwned();
                return;
            }
        } catch (error) {
            isDataGenerationChanged();
            const hasAddModulePromise =
                Boolean(addModulePromise) &&
                (typeof addModulePromise === "object" || typeof addModulePromise === "function");
            if (hasAddModulePromise) {
                observeGenerationSuperseded();
            }
            suppressNativePromiseRejection(addModulePromise, observeGenerationSuperseded);
            // Superseded: disconnectMicrophone() already released both, and
            // the fields may hold a newer connect's stream.
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            cleanupOnFailure(gen.ok);
            throw error;
        }
        if (isConnectSuperseded()) {
            releaseIfStillOwned();
            return;
        }
        const genAfterModule = readGeneration();
        if (!genAfterModule.ok) {
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            cleanupOnFailure(false);
            throw genAfterModule.error;
        }
        if (!isSameMediaGeneration(generation, genAfterModule.value) || isConnectSuperseded()) {
            supersededByGeneration = true;
            releaseIfStillOwned();
            return;
        }
        const stateAfterModule = readAudioContextState(audioContext);
        if (isConnectSuperseded()) {
            releaseIfStillOwned();
            return;
        }
        if (stateAfterModule === "closed") {
            cleanupOnFailure(true);
            throw new Error("Audio context closed during initialization");
        }
        // A track that ended while the worklet module loaded fired "ended"
        // before the listener below existed; tear down before wiring the
        // processor/interval and report it like a later unplug.
        let audioTracks;
        let endedDuringLoad = false;
        try {
            audioTracks = readStreamTracks(stream, "getAudioTracks");
            if (!isConnectSuperseded()) {
                for (const track of audioTracks) {
                    if (readTrackReadyState(track) === "ended") {
                        endedDuringLoad = true;
                        break;
                    }
                    if (isConnectSuperseded()) {
                        break;
                    }
                }
            }
        } catch (error) {
            isDataGenerationChanged();
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            cleanupOnFailure(gen.ok);
            throw error;
        }
        if (isConnectSuperseded()) {
            releaseIfStillOwned();
            return;
        }
        if (endedDuringLoad) {
            finishEndedTrack();
            return;
        }
        try {
            const intervalMs = parseIntervalMs(this.intervalMs, AUDIO_INTERVAL_MS);
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            this.intervalMs = intervalMs;
            if (isConnectSuperseded() || !isSameMediaGeneration(generation, this.generation) || isConnectSuperseded()) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            const maxBufferedSamples = (2 * intervalMs * MIC_SAMPLE_RATE) / 1000;
            const createMediaStreamSource = audioContext.createMediaStreamSource;
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const source = createMediaStreamSource.call(audioContext, stream);
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }

            // Force mono downmix at the node input: input-processor.js reads only
            // channel 0, so a stereo mic whose left channel is silent would send
            // silence under the default channelCountMode ("max").
            const AudioWorkletNodeCtor = getAudioWorkletNodeConstructor();
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            if (!AudioWorkletNodeCtor) {
                throw new Error("AudioWorkletNode is not supported in this browser");
            }
            const processor = new AudioWorkletNodeCtor(audioContext, "input-processor", {
                channelCount: 1,
                channelCountMode: "explicit",
            });
            createdProcessor = processor;
            if (isDisconnected() || isDataGenerationChanged()) {
                releaseIfStillOwned();
                return;
            }
            processorAttempted = true;
            this.processor = processor;
            if (isDisconnected() || isDataGenerationChanged()) {
                releaseIfStillOwned();
                return;
            }
            const genAfterProcessor = readGeneration();
            if (!genAfterProcessor.ok) {
                throw genAfterProcessor.error;
            }
            if (!isSameMediaGeneration(generation, genAfterProcessor.value) || isConnectSuperseded()) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            // A worklet that throws is stopped by the browser and sends nothing
            // more, with the mic still on.
            const isProcessorOwned = () => {
                if (!isGenerationOwned()) return false;
                let currentProcessor;
                try {
                    currentProcessor = this.processor;
                } catch {
                    return false;
                }
                return currentProcessor === processor && isGenerationOwned();
            };
            processor.onprocessorerror = (event) => {
                if (!isProcessorOwned()) {
                    return;
                }
                errorMediaQuietly("The microphone's audio processor stopped:", event);
                invokeMediaCallbackIf(this, "onMicrophoneFailed", isProcessorOwned);
            };
            if (isDisconnected() || isDataGenerationChanged()) {
                releaseIfStillOwned();
                return;
            }

            // Listen for messages (the PCM data) from the worklet. These keep
            // arriving in a hidden tab, where the browser throttles the timer below
            // (Chrome: to once a second, once a minute after 5 minutes hidden), so
            // audio the timer hasn't sent within two intervals is sent from here.
            const processorPort = processor.port;
            if (isDisconnected() || isDataGenerationChanged()) {
                releaseIfStillOwned();
                return;
            }
            processorPort.onmessage = (event) => {
                if (!isProcessorOwned()) {
                    return;
                }
                let samples;
                let length;
                let pcmData;
                try {
                    samples = event && event.data;
                    if (!isProcessorOwned() || !samples || typeof samples !== "object") return;
                    const rawLength = samples.length;
                    if (!isProcessorOwned() || typeof rawLength !== "number" || !Number.isFinite(rawLength)) return;
                    length = Math.floor(rawLength);
                    if (length <= 0) return;
                    pcmData = this.pcmData;
                    if (!isProcessorOwned()) return;
                    const pcmLen = isArrayValue(pcmData) ? readArrayLength(pcmData) : null;
                    if (!isProcessorOwned()) return;
                    if (pcmLen === null) {
                        pcmData = [];
                        this.pcmData = pcmData;
                        if (!isProcessorOwned()) return;
                    }
                    for (let i = 0; i < length; i++) {
                        const sample = samples[i];
                        if (!isProcessorOwned()) return;
                        try {
                            const push = pcmData.push;
                            if (!isProcessorOwned()) return;
                            push.call(pcmData, sample);
                        } catch {
                            if (!isProcessorOwned()) return;
                            const priorLen = readArrayLength(pcmData);
                            if (!isProcessorOwned()) return;
                            pcmData = priorLen === null ? [sample] : [...copyArrayItems(pcmData, priorLen), sample];
                            if (!isProcessorOwned()) return;
                            this.pcmData = pcmData;
                        }
                        if (!isProcessorOwned()) return;
                    }
                } catch (error) {
                    if (!isProcessorOwned()) return;
                    warnMediaQuietly("Ignoring unreadable microphone audio chunk:", error);
                    return;
                }
                if (!isProcessorOwned()) return;
                try {
                    const bufferedLength = readArrayLength(pcmData);
                    if (!isProcessorOwned()) return;
                    if (bufferedLength === null) {
                        this.pcmData = [];
                        return;
                    }
                    if (bufferedLength >= maxBufferedSamples) {
                        const recordChunk = this.recordChunk;
                        if (!isProcessorOwned()) return;
                        recordChunk.call(this);
                    }
                } catch (error) {
                    if (!isProcessorOwned()) return;
                    errorMediaQuietly("Error sending buffered microphone audio chunk:", error);
                }
            };
            if (isDisconnected() || isDataGenerationChanged()) {
                try {
                    processorPort.onmessage = null;
                } catch {
                    // Best effort; the processor is already disconnected.
                }
                releaseIfStillOwned();
                return;
            }

            // Connect the microphone source to the worklet.
            const connectSource = /** @type {(destination: AudioNode) => AudioNode} */ (source.connect);
            if (isDisconnected() || isDataGenerationChanged()) {
                releaseIfStillOwned();
                return;
            }
            connectSource.call(source, processor);
            if (isDisconnected() || isDataGenerationChanged()) {
                releaseIfStillOwned();
                return;
            }

            onTrackEnded(audioTracks, () => {
                const isStreamOwned = () =>
                    isGenerationOwned() &&
                    readTeardownField(() => this.stream) === stream &&
                    isGenerationOwned();
                if (isStreamOwned()) {
                    invokeMediaCallbackIf(this, "onMicrophoneEnded", isStreamOwned);
                }
            });

            // Re-check after wiring and onTrackEnded(): a synchronous "ended"
            // callback or hostile host API may have disconnected or superseded
            // this connect before we arm the interval.
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const genBeforeInterval = readGeneration();
            if (!genBeforeInterval.ok) {
                throw genBeforeInterval.error;
            }
            if (!isSameMediaGeneration(generation, genBeforeInterval.value) || isConnectSuperseded()) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }

            let intervalDisarmed = false;
            const isIntervalOwned = () =>
                !intervalDisarmed &&
                !isDataGenerationChanged() &&
                isGenerationOwned() &&
                !intervalDisarmed &&
                !isDataGenerationChanged();
            const isTargetIntervalCleared = (targetInterval) => {
                const cleared = audioInputClearedIntervals.get(this);
                return Boolean(cleared && cleared.count > disconnectCount && cleared.interval === targetInterval);
            };
            const rollbackInterval = (targetInterval) => {
                intervalDisarmed = true;
                if (!isReplacedByNewerConnect()) {
                    const intervalState = readOwnedFieldState(
                        () => /** @type {unknown} */ (this.interval),
                        targetInterval
                    );
                    if (!isReplacedByNewerConnect()) {
                        let peerReplaced = false;
                        if (intervalState === "unreadable") {
                            const procState = createdProcessor
                                ? readOwnedFieldState(() => this.processor, createdProcessor)
                                : "empty";
                            const ctxState = !isReplacedByNewerConnect()
                                ? readOwnedFieldState(() => this.audioContext, audioContext)
                                : "empty";
                            const streamState =
                                !isReplacedByNewerConnect() && stream
                                    ? readOwnedFieldState(() => this.stream, stream)
                                    : "empty";
                            peerReplaced =
                                procState === "replaced" || ctxState === "replaced" || streamState === "replaced";
                        }
                        if (
                            !isReplacedByNewerConnect() &&
                            (intervalState === "match" ||
                                (intervalState === "unreadable" &&
                                    !peerReplaced &&
                                    !isTargetIntervalCleared(targetInterval)))
                        ) {
                            writeTeardownField(() => {
                                this.interval = null;
                            });
                        }
                    }
                }
                if (!isTargetIntervalCleared(targetInterval)) {
                    clearIntervalQuietly(targetInterval);
                }
            };

            /** @type {ReturnType<typeof setInterval>} */
            let interval;
            try {
                interval = setInterval(() => {
                    if (!isIntervalOwned()) return;
                    invokeMediaCallbackIf(this, "recordChunk", isIntervalOwned);
                }, intervalMs);
            } catch (error) {
                isDataGenerationChanged();
                intervalDisarmed = true;
                throw error;
            }

            if (isConnectSuperseded()) {
                intervalDisarmed = true;
                clearIntervalQuietly(interval);
                releaseIfStillOwned();
                return;
            }
            const genAfterSetInterval = readGeneration();
            if (!genAfterSetInterval.ok) {
                intervalDisarmed = true;
                clearIntervalQuietly(interval);
                throw genAfterSetInterval.error;
            }
            if (!isSameMediaGeneration(generation, genAfterSetInterval.value) || isConnectSuperseded()) {
                supersededByGeneration = true;
                intervalDisarmed = true;
                clearIntervalQuietly(interval);
                releaseIfStillOwned();
                return;
            }

            try {
                this.interval = interval;
            } catch (error) {
                isDataGenerationChanged();
                intervalDisarmed = true;
                rollbackInterval(interval);
                throw error;
            }

            if (isConnectSuperseded()) {
                intervalDisarmed = true;
                rollbackInterval(interval);
                releaseIfStillOwned();
                return;
            }
            const genAfterAssign = readGeneration();
            if (!genAfterAssign.ok) {
                intervalDisarmed = true;
                rollbackInterval(interval);
                throw genAfterAssign.error;
            }
            if (!isSameMediaGeneration(generation, genAfterAssign.value) || isConnectSuperseded()) {
                supersededByGeneration = true;
                intervalDisarmed = true;
                rollbackInterval(interval);
                releaseIfStillOwned();
                return;
            }
        } catch (error) {
            isDataGenerationChanged();
            if (isConnectSuperseded()) {
                releaseIfStillOwned();
                return;
            }
            const gen = readGeneration();
            if (isConnectSuperseded() || (gen.ok && !isSameMediaGeneration(generation, gen.value))) {
                supersededByGeneration = true;
                releaseIfStillOwned();
                return;
            }
            cleanupOnFailure(gen.ok);
            throw error;
        }
    }

    newAudioRecording(b64AudioData) {
        const disconnectCount = audioInputDisconnectCounts.get(this) || 0;
        const connectCount = audioInputConnectCounts.get(this) || 0;
        const isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (!supersededByGeneration && isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        invokeMediaCallbackIf(
            this,
            "onNewAudioRecordingChunk",
            () =>
                (audioInputDisconnectCounts.get(this) || 0) === disconnectCount &&
                (audioInputConnectCounts.get(this) || 0) === connectCount &&
                !isGenerationSuperseded(),
            b64AudioData
        );
    }

    recordChunk() {
        const recordChunkCount = (audioInputRecordChunkCounts.get(this) || 0) + 1;
        audioInputRecordChunkCounts.set(this, recordChunkCount);
        const disconnectCount = audioInputDisconnectCounts.get(this) || 0;
        const connectCount = audioInputConnectCounts.get(this) || 0;
        const isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (!supersededByGeneration && isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioInputDisconnectCounts.get(this) || 0) !== disconnectCount ||
            (audioInputConnectCounts.get(this) || 0) !== connectCount ||
            (audioInputRecordChunkCounts.get(this) || 0) !== recordChunkCount ||
            isGenerationSuperseded();
        const pcmData = readTeardownField(() => this.pcmData);
        if (isSuperseded()) return;
        if (!pcmData || !isArrayValue(pcmData)) {
            writeTeardownField(() => {
                this.pcmData = [];
            });
            return;
        }
        const length = readArrayLength(pcmData);
        if (isSuperseded()) return;
        if (length === null) {
            writeTeardownField(() => {
                this.pcmData = [];
            });
            return;
        }
        if (length === 0) return;
        let cleared = false;
        writeTeardownField(() => {
            this.pcmData = [];
            cleared = true;
        });
        if (isSuperseded()) return;
        /** @type {ArrayBuffer} */
        let buffer;
        try {
            buffer = new ArrayBuffer(length * 2);
        } catch (error) {
            if (!cleared && !isSuperseded()) {
                writeTeardownField(() => {
                    pcmData.length = 0;
                });
            }
            if (!isSuperseded()) {
                errorMediaQuietly("Error allocating microphone audio buffer:", error);
            }
            return;
        }
        if (isSuperseded()) return;
        const view = new DataView(buffer);
        for (let i = 0; i < length; i++) {
            try {
                if (i in pcmData) {
                    if (isSuperseded()) return;
                    const sample = pcmData[i];
                    if (isSuperseded()) return;
                    if (typeof sample === "number" && Number.isFinite(sample)) {
                        view.setInt16(i * 2, sample, true);
                    }
                }
            } catch {
                // Leave unreadable sample slot as silence (0).
            }
            if (isSuperseded()) return;
        }
        if (!cleared && !isSuperseded()) {
            writeTeardownField(() => {
                pcmData.length = 0;
            });
        }
        if (isSuperseded()) return;

        const uint8Array = new Uint8Array(buffer);
        let binaryString = "";
        const chunkSize = 8192; // Process in 8KB chunks
        for (let i = 0; i < uint8Array.length; i += chunkSize) {
            const chunk = uint8Array.subarray(i, i + chunkSize);
            binaryString += String.fromCharCode(...chunk);
        }

        const base64 = encodeBinaryStringToBase64(binaryString);
        if (isSuperseded()) return;
        invokeMediaCallbackIf(this, "newAudioRecording", () => !isSuperseded(), base64);
    }

    /**
     * Releases local connectMicrophone() resources when storing them fails or
     * the connect is superseded before disconnectMicrophone() owns them.
     * @param {AudioContext | null} audioContext
     * @param {MediaStream | null} [stream]
     * @param {{
     *   clearAudioContextField?: boolean,
     *   clearStreamField?: boolean,
     *   audioContextState?: "match" | "empty" | "replaced" | "unreadable",
     *   streamState?: "match" | "empty" | "replaced" | "unreadable",
     * }} [options]
     */
    _releaseConnectResources(audioContext, stream = null, options = undefined) {
        const trackSelf = isWeakKey(this);
        const callerOwnership = trackSelf ? audioInputActiveReleaseOwnership.get(this) || null : null;
        if (trackSelf) {
            audioInputReleaseConnectCounts.set(this, (audioInputReleaseConnectCounts.get(this) || 0) + 1);
        }
        const connectBefore = trackSelf ? audioInputConnectCounts.get(this) || 0 : 0;
        const disconnectBefore = trackSelf ? audioInputDisconnectCounts.get(this) || 0 : 0;
        const isDataGenerationChanged = trackSelf ? createOwnDataChangeChecker(this, "generation") : () => false;
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isReplaced = () =>
            (trackSelf && (audioInputConnectCounts.get(this) || 0) !== connectBefore) || isGenerationSuperseded();
        const isStillOwned = () =>
            (callerOwnership ? isOwnedForLog(callerOwnership) : true) &&
            !isReplaced() &&
            (!trackSelf || (audioInputDisconnectCounts.get(this) || 0) === disconnectBefore);
        if (stream) {
            const alreadyReleased = isWeakKey(stream) && releasedAudioInputResources.has(stream);
            if (!alreadyReleased) {
                if (isWeakKey(stream)) releasedAudioInputResources.add(stream);
                stopStreamTracks(stream, "microphone", isStillOwned);
            }
            const clearStream =
                !isReplaced() &&
                (() => {
                    const explicitClear = options ? options.clearStreamField : undefined;
                    if (isReplaced()) return false;
                    if (typeof explicitClear === "boolean") return explicitClear;
                    const explicitState = options ? options.streamState : undefined;
                    if (isReplaced()) return false;
                    const state = explicitState || readOwnedFieldState(() => this.stream, stream);
                    return !isReplaced() && (state === "match" || state === "unreadable");
                })();
            if (clearStream) {
                writeTeardownField(() => {
                    this.stream = null;
                });
            }
        }
        if (audioContext) {
            const clearAudioContext =
                !isReplaced() &&
                (() => {
                    const explicitClear = options ? options.clearAudioContextField : undefined;
                    if (isReplaced()) return false;
                    if (typeof explicitClear === "boolean") return explicitClear;
                    const explicitState = options ? options.audioContextState : undefined;
                    if (isReplaced()) return false;
                    const state = explicitState || readOwnedFieldState(() => this.audioContext, audioContext);
                    return !isReplaced() && (state === "match" || state === "unreadable");
                })();
            if (clearAudioContext) {
                writeTeardownField(() => {
                    this.audioContext = null;
                });
            }
            const alreadyClosed = isWeakKey(audioContext) && releasedAudioInputResources.has(audioContext);
            if (!alreadyClosed) {
                if (isWeakKey(audioContext)) releasedAudioInputResources.add(audioContext);
                runAudioInputCloseContext(this, audioContext, null, isStillOwned);
            }
        }
    }

    /** @param {AudioContext | null} audioContext */
    _closeAudioContext(audioContext) {
        const trackSelf = isWeakKey(this);
        const callerOwnership = trackSelf ? audioInputActiveCloseOwnership.get(this) || null : null;
        const connectBefore = trackSelf ? audioInputConnectCounts.get(this) || 0 : 0;
        const disconnectBefore = trackSelf ? audioInputDisconnectCounts.get(this) || 0 : 0;
        const isDataGenerationChanged = trackSelf ? createOwnDataChangeChecker(this, "generation") : () => false;
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        if (trackSelf) {
            audioInputCloseContextCalls.set(this, (audioInputCloseContextCalls.get(this) || 0) + 1);
        }
        if (isWeakKey(audioContext)) {
            audioInputContextCloseCounts.set(
                audioContext,
                (audioInputContextCloseCounts.get(audioContext) || 0) + 1
            );
        }
        const isStillOwned = () =>
            (callerOwnership ? isOwnedForLog(callerOwnership) : true) &&
            (!trackSelf ||
                (!isGenerationSuperseded() &&
                    (audioInputConnectCounts.get(this) || 0) === connectBefore &&
                    (audioInputDisconnectCounts.get(this) || 0) === disconnectBefore));
        closeAudioContext(audioContext, "Error closing microphone audio context", isStillOwned);
    }

    disconnectMicrophone() {
        const nextDisconnectCount = (audioInputDisconnectCounts.get(this) || 0) + 1;
        audioInputDisconnectCounts.set(this, nextDisconnectCount);
        const connectCount = audioInputConnectCounts.get(this) || 0;
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isSuperseded = () =>
            (audioInputDisconnectCounts.get(this) || 0) !== nextDisconnectCount ||
            (audioInputConnectCounts.get(this) || 0) !== connectCount ||
            isGenerationSuperseded();
        bumpMediaGeneration(this, "generation", () => !isSuperseded());
        isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        /** @type {MediaStream | null} */
        let stream = null;
        if (!isSuperseded()) {
            const readStream = readTeardownField(() => this.stream);
            if (!isSuperseded()) {
                stream = readStream;
            }
        }
        /** @type {AudioWorkletNode | null} */
        let processor = null;
        if (!isSuperseded()) {
            const readProcessor = readTeardownField(() => this.processor);
            if (!isSuperseded()) {
                processor = readProcessor;
            }
        }
        /** @type {AudioContext | null} */
        let audioContext = null;
        if (!isSuperseded()) {
            const readAudioContext = readTeardownField(() => this.audioContext);
            if (!isSuperseded()) {
                audioContext = readAudioContext;
            }
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.stream = null;
            });
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.processor = null;
            });
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.audioContext = null;
            });
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.pcmData = [];
            });
        }

        /** @type {unknown} */
        let interval = null;
        if (!isSuperseded()) {
            const readInterval = readTeardownField(() => /** @type {unknown} */ (this.interval));
            if (!isSuperseded()) {
                interval = readInterval;
            }
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.interval = null;
            });
            isGenerationSuperseded();
        }
        if (interval !== null && interval !== undefined) {
            if (!isSuperseded()) {
                audioInputClearedIntervals.set(this, { count: nextDisconnectCount, interval });
            }
            clearIntervalQuietly(interval);
            isGenerationSuperseded();
        }

        if (stream && (!isWeakKey(stream) || !releasedAudioInputResources.has(stream))) {
            if (isWeakKey(stream)) releasedAudioInputResources.add(stream);
            stopStreamTracks(stream, "microphone", () => !isSuperseded());
        }
        if (processor && (!isWeakKey(processor) || !releasedAudioInputResources.has(processor))) {
            if (isWeakKey(processor)) releasedAudioInputResources.add(processor);
            // Messages the worklet posted before this are still queued; without
            // a handler they don't land in the next connection's pcmData.
            try {
                const port = processor.port;
                isGenerationSuperseded();
                if (port) {
                    port.onmessage = null;
                    isGenerationSuperseded();
                }
            } catch (error) {
                if (!isSuperseded()) {
                    errorMediaQuietly("Error clearing microphone processor message handler", error);
                }
            }
            try {
                const disconnect = /** @type {unknown} */ (processor.disconnect);
                isGenerationSuperseded();
                if (typeof disconnect === "function") {
                    disconnect.call(processor);
                }
            } catch (error) {
                if (!isSuperseded()) {
                    errorMediaQuietly("Error disconnecting microphone processor", error);
                }
            }
        }
        const shouldCloseContext = audioContext
            ? !isWeakKey(audioContext) || !releasedAudioInputResources.has(audioContext)
            : !isSuperseded();
        if (shouldCloseContext) {
            if (isWeakKey(audioContext)) releasedAudioInputResources.add(audioContext);
            runAudioInputCloseContext(
                this,
                audioContext,
                audioContext ? null : () => !isSuperseded(),
                () => !isSuperseded()
            );
        }
    }
}

/**
 * Tracks active MicLevelMeter.stop() calls independently of instance
 * properties so a frozen instance or throwing `stopping` accessor still
 * prevents re-entrant onLevel(0) recursion.
 * @type {WeakSet<object>}
 */
const stoppingMicLevelMeters = new WeakSet();

/**
 * Counts stop() runs per MicLevelMeter so start() and runTick() can detect
 * re-entrant stop() calls across AudioContext construction, context wiring,
 * requestAnimationFrame(), and frame assignment.
 * @type {WeakMap<object, number>}
 */
const micLevelMeterStopCounts = new WeakMap();

/**
 * Counts MicLevelMeter.stop() runs that observed an own-data `generation`
 * mutation so `start()` still detects generation supersession even if a later
 * hook inside entry `stop()` (e.g. `context.close()`) bounces `generation` back
 * before `stop()` returns.
 * @type {WeakMap<object, number>}
 */
const micLevelMeterStopGenSupersededCounts = new WeakMap();

/**
 * Counts synthetic micLevelMeterStopCounts bumps made by
 * runMicLevelMeterStop() for non-delegating `stop` overrides so delegation
 * checks only report true when MicLevelMeter.prototype.stop itself actually
 * ran.
 * @type {WeakMap<object, number>}
 */
const micLevelMeterSyntheticStopCounts = new WeakMap();

/**
 * Returns the count of non-synthetic stop bumps on a MicLevelMeter so
 * `runMicLevelMeterStop(meter, ...)` predicates still fall back to
 * `MicLevelMeter.prototype.stop` after an inner synthetic stop bump while
 * skipping fallback when a real stop ran.
 * @param {object} meter
 * @returns {number}
 */
function readMicLevelMeterRealStopCount(meter) {
    return (micLevelMeterStopCounts.get(meter) || 0) - (micLevelMeterSyntheticStopCounts.get(meter) || 0);
}

/**
 * Counts start() entries per MicLevelMeter so stop() can detect re-entrant
 * start() calls across frame cancellation, context teardown, and _emitLevel(0).
 * @type {WeakMap<object, number>}
 */
const micLevelMeterStartCounts = new WeakMap();

/**
 * Counts requestAnimationFrame() arming entries per MicLevelMeter so a nested
 * tick/restart supersedes the outer arming attempt even if clearing an older
 * `this.frame` failed on entry.
 * @type {WeakMap<object, number>}
 */
const micLevelMeterFrameArmCounts = new WeakMap();

/**
 * Counts prototype `_emitLevel()` runs per MicLevelMeter so `stop()` does not
 * run the fallback `_emitLevel(0)` a second time when an override delegates to
 * `MicLevelMeter.prototype._emitLevel` and then throws.
 * @type {WeakMap<object, number>}
 */
const micLevelMeterEmitCounts = new WeakMap();

/**
 * Tracks AudioContext instances already closed by MicLevelMeter.stop() so
 * superseded start() rollbacks do not close the same context twice.
 * @type {WeakSet<object>}
 */
const closedMicLevelContexts = new WeakSet();

/**
 * Tracks active MicLevelMeter requestAnimationFrame() arming frames so
 * rollback knows which handles prototype stop() already cancelled.
 * @type {Array<{ meter: MicLevelMeter, cancelledFrames: Set<unknown> }>}
 */
const activeMicLevelFrameArms = [];

/**
 * Runs MicLevelMeter.stop() in isolation, falling back to the prototype method
 * if the property getter throws, is not a function, or throws during execution
 * (without double-running when the prototype itself ran). Aborts before
 * invoking `stop` or the prototype fallback if a re-entrant start()/stop()
 * changes lifecycle ownership (or `shouldRun()` returns false).
 * @param {MicLevelMeter} meter
 * @param {(() => boolean) | null} [shouldRun]
 * @param {{ onSuperseded?: (() => void) | null } | null} [options]
 * @returns {boolean}
 */
function runMicLevelMeterStop(meter, shouldRun = null, options = null) {
    const onSuperseded = options && typeof options.onSuperseded === "function" ? options.onSuperseded : null;
    if (shouldRun && !shouldRun()) {
        if (onSuperseded) onSuperseded();
        return false;
    }
    const fallback = MicLevelMeter.prototype.stop;
    const beforeStartCount = micLevelMeterStartCounts.get(meter) || 0;
    const beforeStopCount = micLevelMeterStopCounts.get(meter) || 0;
    const beforeSyntheticStopCount = micLevelMeterSyntheticStopCounts.get(meter) || 0;
    const beforeFrameArmCount = micLevelMeterFrameArmCounts.get(meter) || 0;
    const otherLifecycleChanged = () =>
        (micLevelMeterStartCounts.get(meter) || 0) !== beforeStartCount ||
        (micLevelMeterFrameArmCounts.get(meter) || 0) !== beforeFrameArmCount;
    const lifecycleChanged = () =>
        otherLifecycleChanged() ||
        (micLevelMeterStopCounts.get(meter) || 0) !== beforeStopCount;
    const delegatedToPrototype = () =>
        (micLevelMeterStopCounts.get(meter) || 0) - beforeStopCount >
        (micLevelMeterSyntheticStopCounts.get(meter) || 0) - beforeSyntheticStopCount;
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (meter.stop);
        if (lifecycleChanged() || (shouldRun && !shouldRun())) {
            if (onSuperseded) onSuperseded();
            return false;
        }
        if (typeof method !== "function") {
            throw new TypeError("stop is not a function");
        }
        called = method;
        method.call(meter);
        if (delegatedToPrototype()) {
            return true;
        }
        if ((shouldRun ? lifecycleChanged() : otherLifecycleChanged()) || (shouldRun && !shouldRun())) {
            if (onSuperseded) onSuperseded();
            return false;
        }
        if ((micLevelMeterStopCounts.get(meter) || 0) === beforeStopCount) {
            micLevelMeterStopCounts.set(meter, beforeStopCount + 1);
            micLevelMeterSyntheticStopCounts.set(
                meter,
                (micLevelMeterSyntheticStopCounts.get(meter) || 0) + 1
            );
        }
        return true;
    } catch {
        if (otherLifecycleChanged() || delegatedToPrototype() || (shouldRun && !shouldRun())) {
            if (onSuperseded && (called === null || otherLifecycleChanged() || !delegatedToPrototype())) {
                onSuperseded();
            }
            return false;
        }
        if (called !== fallback && typeof fallback === "function") {
            try {
                fallback.call(meter);
                return true;
            } catch {
                // Best effort; never let meter cleanup throw.
            }
        }
        return false;
    }
}

/** Reports a microphone stream's loudness (0-1) about 60 times a second. */
class MicLevelMeter {
    /** @param {((level: number) => void)=} onLevel */
    constructor(onLevel) {
        /** @type {(level: number) => void} */
        this.onLevel = typeof onLevel === "function" ? onLevel : () => {};
        this.context = null;
        this.frame = null;
        this.stopping = false;
        this.generation = 0;
    }

    /**
     * @param {number} level
     * @param {(() => boolean) | undefined} [shouldRun]
     */
    _emitLevel(level, shouldRun) {
        if (isWeakKey(this)) {
            micLevelMeterEmitCounts.set(this, (micLevelMeterEmitCounts.get(this) || 0) + 1);
        }
        if (typeof shouldRun === "function" && !shouldRun()) return;
        const onLevel = this.onLevel;
        if (typeof shouldRun === "function" && !shouldRun()) return;
        if (typeof onLevel === "function") onLevel.call(this, level);
    }

    /** Throws if the browser refuses the audio context or the stream; nothing is left running then. */
    start(stream) {
        const startCount = (micLevelMeterStartCounts.get(this) || 0) + 1;
        micLevelMeterStartCounts.set(this, startCount);
        const stopCountBeforeClaim = micLevelMeterStopCounts.get(this) || 0;
        const realStopCountBeforeClaim = readMicLevelMeterRealStopCount(this);
        const stopGenSupersededBeforeClaim = micLevelMeterStopGenSupersededCounts.get(this) || 0;
        const isClaimCurrent = () =>
            (micLevelMeterStartCounts.get(this) || 0) === startCount &&
            (micLevelMeterStopCounts.get(this) || 0) === stopCountBeforeClaim;
        const generation = claimMediaGeneration(this, "generation", isClaimCurrent);
        if (!isClaimCurrent()) {
            return;
        }
        const generationHadOwnData = hasOwnDataProperty(this, "generation");
        let supersededByGeneration = false;
        const isDataGenerationChanged = () => {
            if (
                !supersededByGeneration &&
                isOwnDataFieldChanged(this, "generation", generation, generationHadOwnData)
            ) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const canRunEntryStop = () =>
            (micLevelMeterStartCounts.get(this) || 0) === startCount &&
            readMicLevelMeterRealStopCount(this) === realStopCountBeforeClaim &&
            !isDataGenerationChanged();
        let entryStopSuperseded = false;
        runMicLevelMeterStop(this, canRunEntryStop, {
            onSuperseded: () => {
                entryStopSuperseded = true;
            },
        });
        if ((micLevelMeterStopGenSupersededCounts.get(this) || 0) !== stopGenSupersededBeforeClaim) {
            supersededByGeneration = true;
        }
        const startStopCount = micLevelMeterStopCounts.get(this) || 0;
        const startRealStopCount = readMicLevelMeterRealStopCount(this);
        const isLifecycleCurrent = () =>
            (micLevelMeterStartCounts.get(this) || 0) === startCount &&
            (micLevelMeterStopCounts.get(this) || 0) === startStopCount;
        const isStartCurrent = () => isLifecycleCurrent() && !isDataGenerationChanged();
        const canRunStartStop = () =>
            (micLevelMeterStartCounts.get(this) || 0) === startCount &&
            readMicLevelMeterRealStopCount(this) === startRealStopCount &&
            !isDataGenerationChanged();
        if (
            entryStopSuperseded ||
            startStopCount > stopCountBeforeClaim + 1 ||
            !stream ||
            !isStartCurrent() ||
            !isSameMediaGeneration(generation, this.generation) ||
            !isStartCurrent()
        ) {
            return;
        }
        /** @type {AudioContext | null} */
        let createdContext = null;
        let contextAssigned = false;
        try {
            const AudioContextCtor = getAudioContextConstructor();
            if (!isStartCurrent()) return;
            if (!AudioContextCtor) {
                throw new Error("AudioContext is not supported in this browser");
            }
            const context = new AudioContextCtor();
            createdContext = context;
            if (!isStartCurrent() || !isSameMediaGeneration(generation, this.generation) || !isStartCurrent()) {
                supersededByGeneration = true;
                createdContext = null;
                if (!isWeakKey(context) || !closedMicLevelContexts.has(context)) {
                    if (isWeakKey(context)) closedMicLevelContexts.add(context);
                    closeAudioContext(context);
                }
                return;
            }
            contextAssigned = true;
            this.context = context;
            // Created after awaiting getUserMedia, i.e. possibly without a user
            // gesture, so it can start suspended (always in Safari).
            if (isStartCurrent() && readAudioContextState(context) === "suspended" && isStartCurrent()) {
                let resumeResult;
                try {
                    const resume = context.resume;
                    if (isStartCurrent() && typeof resume === "function") {
                        resumeResult = resume.call(context);
                    }
                } catch {
                    // Best effort; the meter still reads silence if resume is blocked.
                } finally {
                    isDataGenerationChanged();
                }
                suppressPromiseRejection(resumeResult, isStartCurrent);
            }
            isDataGenerationChanged();
            if ((micLevelMeterStartCounts.get(this) || 0) !== startCount) {
                if (!isWeakKey(context) || !closedMicLevelContexts.has(context)) {
                    if (isWeakKey(context)) closedMicLevelContexts.add(context);
                    closeAudioContext(context);
                }
                return;
            }
            const currentContext = this.context;
            const replacedDuringSetup = (micLevelMeterStartCounts.get(this) || 0) !== startCount;
            if (replacedDuringSetup || !isStartCurrent() || currentContext !== context) {
                if (!replacedDuringSetup && currentContext === context) {
                    writeTeardownField(() => {
                        this.context = null;
                    });
                }
                if (!isWeakKey(context) || !closedMicLevelContexts.has(context)) {
                    if (isWeakKey(context)) closedMicLevelContexts.add(context);
                    closeAudioContext(context);
                }
                return;
            }
            const abortIfNotCurrent = () => {
                if (isStartCurrent()) return false;
                if (
                    (micLevelMeterStartCounts.get(this) || 0) === startCount &&
                    readTeardownField(() => this.context) === context &&
                    (micLevelMeterStartCounts.get(this) || 0) === startCount
                ) {
                    writeTeardownField(() => {
                        this.context = null;
                    });
                }
                if (!isWeakKey(context) || !closedMicLevelContexts.has(context)) {
                    if (isWeakKey(context)) closedMicLevelContexts.add(context);
                    closeAudioContext(context);
                }
                return true;
            };
            const createAnalyser = context.createAnalyser;
            if (abortIfNotCurrent()) return;
            const analyser = createAnalyser.call(context);
            if (abortIfNotCurrent()) return;
            analyser.fftSize = 512;
            if (abortIfNotCurrent()) return;
            const createMediaStreamSource = context.createMediaStreamSource;
            if (abortIfNotCurrent()) return;
            const source = createMediaStreamSource.call(context, stream);
            if (abortIfNotCurrent()) return;
            const connectSource = /** @type {(destination: AudioNode) => AudioNode} */ (source.connect);
            if (abortIfNotCurrent()) return;
            connectSource.call(source, analyser);
            if (abortIfNotCurrent()) return;
            const fftSize = analyser.fftSize;
            if (abortIfNotCurrent()) return;
            const samples = new Float32Array(Number.isFinite(fftSize) && fftSize > 0 ? fftSize : 0);
            const runTick = () => {
                if (abortIfNotCurrent() || this.context !== context || abortIfNotCurrent()) return;
                if (readAudioContextState(context) === "closed") {
                    runMicLevelMeterStop(this, canRunStartStop);
                    return;
                }
                if (abortIfNotCurrent()) return;
                const getFloatTimeDomainData = analyser.getFloatTimeDomainData;
                if (abortIfNotCurrent()) return;
                getFloatTimeDomainData.call(analyser, samples);
                if (abortIfNotCurrent()) return;
                if (readAudioContextState(context) === "closed") {
                    runMicLevelMeterStop(this, canRunStartStop);
                    return;
                }
                if (abortIfNotCurrent()) return;
                let sum = 0;
                let validSamples = 0;
                for (const sample of samples) {
                    if (Number.isFinite(sample)) {
                        sum += sample * sample;
                        validSamples++;
                    }
                }
                // Map -60..0 dBFS to 0..1: perceived loudness is logarithmic,
                // and a linear scale pins loud microphones at the top.
                let level = 0;
                if (validSamples > 0) {
                    const dbfs = 10 * Math.log10(sum / validSamples + 1e-12);
                    const normalized = Math.min(1, Math.max(0, (dbfs + 60) / 60));
                    if (Number.isFinite(normalized)) {
                        level = normalized;
                    }
                }
                const emitLevel = this._emitLevel;
                if (abortIfNotCurrent()) return;
                if (emitLevel === MicLevelMeter.prototype._emitLevel) {
                    emitLevel.call(this, level, isStartCurrent);
                } else {
                    emitLevel.call(this, level);
                }
                if (abortIfNotCurrent()) return;
                if (this.context === context) {
                    if (abortIfNotCurrent()) return;
                    if (readAudioContextState(context) === "closed") {
                        runMicLevelMeterStop(this, canRunStartStop);
                    } else if (!abortIfNotCurrent()) {
                        const armCount = (micLevelMeterFrameArmCounts.get(this) || 0) + 1;
                        micLevelMeterFrameArmCounts.set(this, armCount);
                        let frameFired = false;
                        let frameDisarmed = false;
                        const isFrameArmOwned = () =>
                            !frameFired &&
                            isStartCurrent() &&
                            (micLevelMeterFrameArmCounts.get(this) || 0) === armCount;
                        const canRunFrameArmStop = () =>
                            !frameFired &&
                            canRunStartStop() &&
                            (micLevelMeterFrameArmCounts.get(this) || 0) === armCount;
                        /** @type {{ meter: MicLevelMeter, cancelledFrames: Set<unknown> }} */
                        const armRecord = { meter: this, cancelledFrames: new Set() };
                        activeMicLevelFrameArms.push(armRecord);
                        const rollbackFrame = (targetFrame) => {
                            isDataGenerationChanged();
                            frameDisarmed = true;
                            const isFrameReplaced = () =>
                                (micLevelMeterStartCounts.get(this) || 0) !== startCount ||
                                (micLevelMeterFrameArmCounts.get(this) || 0) !== armCount;
                            if (!isFrameReplaced()) {
                                const frameState = readOwnedFieldState(
                                    () => /** @type {unknown} */ (this.frame),
                                    targetFrame
                                );
                                isDataGenerationChanged();
                                if (!isFrameReplaced()) {
                                    const ctxState =
                                        frameState === "unreadable"
                                            ? readOwnedFieldState(() => this.context, context)
                                            : "empty";
                                    isDataGenerationChanged();
                                    const alreadyCancelled = armRecord.cancelledFrames.has(targetFrame);
                                    if (
                                        !isFrameReplaced() &&
                                        (frameState === "match" ||
                                            (frameState === "unreadable" &&
                                                ctxState !== "replaced" &&
                                                !alreadyCancelled))
                                    ) {
                                        writeTeardownField(() => {
                                            this.frame = null;
                                        });
                                        isDataGenerationChanged();
                                    }
                                }
                            }
                            if (!frameFired && !armRecord.cancelledFrames.has(targetFrame)) {
                                cancelAnimationFrameQuietly(targetFrame);
                            }
                            isDataGenerationChanged();
                        };
                        try {
                            /** @type {ReturnType<typeof requestAnimationFrame>} */
                            let frame;
                            try {
                                frame = requestAnimationFrame(() => {
                                    if (frameDisarmed || frameFired) return;
                                    frameFired = true;
                                    onFrame();
                                });
                            } catch (error) {
                                isDataGenerationChanged();
                                frameDisarmed = true;
                                throw error;
                            }
                            let stillOwned = false;
                            try {
                                stillOwned =
                                    isFrameArmOwned() &&
                                    this.context === context &&
                                    isFrameArmOwned() &&
                                    readAudioContextState(context) !== "closed" &&
                                    isFrameArmOwned();
                            } catch (error) {
                                isDataGenerationChanged();
                                frameDisarmed = true;
                                if (!frameFired && !armRecord.cancelledFrames.has(frame)) {
                                    cancelAnimationFrameQuietly(frame);
                                }
                                throw error;
                            }
                            if (!stillOwned) {
                                isDataGenerationChanged();
                                frameDisarmed = true;
                                if (!frameFired && !armRecord.cancelledFrames.has(frame)) {
                                    cancelAnimationFrameQuietly(frame);
                                }
                                if (
                                    isFrameArmOwned() &&
                                    readTeardownField(() => this.context) === context &&
                                    isFrameArmOwned() &&
                                    readAudioContextState(context) === "closed" &&
                                    isFrameArmOwned()
                                ) {
                                    runMicLevelMeterStop(this, canRunFrameArmStop);
                                } else if (isLifecycleCurrent() && isDataGenerationChanged()) {
                                    abortIfNotCurrent();
                                }
                                return;
                            }
                            try {
                                this.frame = frame;
                            } catch (error) {
                                rollbackFrame(frame);
                                throw error;
                            }
                            let ownedAfterAssign = false;
                            try {
                                ownedAfterAssign =
                                    isFrameArmOwned() &&
                                    this.context === context &&
                                    isFrameArmOwned() &&
                                    readAudioContextState(context) !== "closed" &&
                                    isFrameArmOwned();
                            } catch (error) {
                                rollbackFrame(frame);
                                throw error;
                            }
                            if (!ownedAfterAssign) {
                                rollbackFrame(frame);
                                if (
                                    isFrameArmOwned() &&
                                    readTeardownField(() => this.context) === context &&
                                    isFrameArmOwned() &&
                                    readAudioContextState(context) === "closed" &&
                                    isFrameArmOwned()
                                ) {
                                    runMicLevelMeterStop(this, canRunFrameArmStop);
                                } else if (isLifecycleCurrent() && isDataGenerationChanged()) {
                                    abortIfNotCurrent();
                                }
                            }
                        } finally {
                            const idx = activeMicLevelFrameArms.lastIndexOf(armRecord);
                            if (idx !== -1) activeMicLevelFrameArms.splice(idx, 1);
                        }
                    }
                }
            };
            const isFrameContextCurrent = () => {
                try {
                    return isStartCurrent() && this.context === context && isStartCurrent();
                } catch {
                    return isStartCurrent();
                }
            };
            const onFrame = () => {
                if (!isLifecycleCurrent()) return;
                if (abortIfNotCurrent()) return;
                let currentContext;
                try {
                    currentContext = this.context;
                } catch (error) {
                    if (!isStartCurrent()) {
                        if (isLifecycleCurrent()) {
                            abortIfNotCurrent();
                        }
                        return;
                    }
                    errorMediaQuietly("Error in MicLevelMeter tick:", error);
                    if (!isFrameContextCurrent()) {
                        if (isLifecycleCurrent() && isDataGenerationChanged()) {
                            abortIfNotCurrent();
                        }
                        return;
                    }
                    runMicLevelMeterStop(this, canRunStartStop);
                    if (!isWeakKey(context) || !closedMicLevelContexts.has(context)) {
                        if (isWeakKey(context)) closedMicLevelContexts.add(context);
                        closeAudioContext(context);
                    }
                    return;
                }
                if (abortIfNotCurrent() || currentContext !== context) return;
                writeTeardownField(() => {
                    this.frame = null;
                });
                try {
                    runTick();
                } catch (error) {
                    if (isFrameContextCurrent()) {
                        errorMediaQuietly("Error in MicLevelMeter tick:", error);
                        if (isFrameContextCurrent()) {
                            runMicLevelMeterStop(this, canRunStartStop);
                            if (!isWeakKey(context) || !closedMicLevelContexts.has(context)) {
                                if (isWeakKey(context)) closedMicLevelContexts.add(context);
                                closeAudioContext(context);
                            }
                            return;
                        }
                    }
                    if (isLifecycleCurrent() && isDataGenerationChanged()) {
                        abortIfNotCurrent();
                    }
                }
            };
            runTick();
        } catch (error) {
            let isCurrentGeneration = false;
            let generationReplaced = false;
            if (isDataGenerationChanged()) {
                generationReplaced = true;
            } else {
                try {
                    const currentGeneration = this.generation;
                    isCurrentGeneration = currentGeneration === generation;
                    generationReplaced = !isCurrentGeneration;
                    if (generationReplaced) {
                        supersededByGeneration = true;
                    }
                } catch {
                    // Treat unreadable generation as non-current; still close local context below.
                    if (isDataGenerationChanged()) {
                        generationReplaced = true;
                    }
                }
            }
            const stoppedSinceStart = (micLevelMeterStopCounts.get(this) || 0) !== startStopCount;
            if (isCurrentGeneration && !stoppedSinceStart) {
                runMicLevelMeterStop(this, canRunStartStop);
            }
            if (createdContext && (!isWeakKey(createdContext) || !closedMicLevelContexts.has(createdContext))) {
                if (contextAssigned && (micLevelMeterStartCounts.get(this) || 0) === startCount) {
                    const stopCountBeforeClear = micLevelMeterStopCounts.get(this) || 0;
                    clearOwnedMediaField(
                        this,
                        "context",
                        createdContext,
                        () => !generationReplaced && !isDataGenerationChanged(),
                        () =>
                            (micLevelMeterStartCounts.get(this) || 0) === startCount &&
                            (micLevelMeterStopCounts.get(this) || 0) === stopCountBeforeClear
                    );
                }
                if (!isWeakKey(createdContext) || !closedMicLevelContexts.has(createdContext)) {
                    if (isWeakKey(createdContext)) closedMicLevelContexts.add(createdContext);
                    closeAudioContext(createdContext);
                }
            }
            throw error;
        }
    }

    stop() {
        const nextStopCount = (micLevelMeterStopCounts.get(this) || 0) + 1;
        micLevelMeterStopCounts.set(this, nextStopCount);
        const startCount = micLevelMeterStartCounts.get(this) || 0;
        const frameArmCount = micLevelMeterFrameArmCounts.get(this) || 0;
        const isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (!supersededByGeneration && isDataGenerationChanged()) {
                supersededByGeneration = true;
                micLevelMeterStopGenSupersededCounts.set(
                    this,
                    (micLevelMeterStopGenSupersededCounts.get(this) || 0) + 1
                );
            }
            return supersededByGeneration;
        };
        const isRestarted = () =>
            (micLevelMeterStartCounts.get(this) || 0) !== startCount ||
            (micLevelMeterFrameArmCounts.get(this) || 0) !== frameArmCount ||
            isGenerationSuperseded();
        const isSuperseded = () =>
            (micLevelMeterStopCounts.get(this) || 0) !== nextStopCount || isRestarted();
        /** @type {unknown} */
        let frame = null;
        if (!isSuperseded()) {
            const readFrame = readTeardownField(() => /** @type {unknown} */ (this.frame));
            if (!isSuperseded()) {
                frame = readFrame;
            }
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.frame = null;
            });
            isGenerationSuperseded();
        }
        if (frame !== null && frame !== undefined) {
            for (const arm of activeMicLevelFrameArms) {
                if (arm.meter === this) {
                    arm.cancelledFrames.add(frame);
                }
            }
        }
        cancelAnimationFrameQuietly(frame);
        if (isSuperseded()) return;
        /** @type {AudioContext | null} */
        let context = null;
        let contextReadFailed = false;
        try {
            context = this.context;
        } catch {
            contextReadFailed = true;
        }
        if (isSuperseded()) return;
        if (context || contextReadFailed) {
            writeTeardownField(() => {
                this.context = null;
            });
            isGenerationSuperseded();
        }
        if (context && (!isWeakKey(context) || !closedMicLevelContexts.has(context))) {
            if (isWeakKey(context)) closedMicLevelContexts.add(context);
            closeAudioContext(context, undefined, () => !isSuperseded());
        }
        if (isSuperseded()) return;
        if (stoppingMicLevelMeters.has(this) || readTeardownField(() => this.stopping)) return;
        if (isSuperseded()) return;
        stoppingMicLevelMeters.add(this);
        writeTeardownField(() => {
            this.stopping = true;
        });
        const fallbackEmitLevel = MicLevelMeter.prototype._emitLevel;
        const beforeEmitCount = micLevelMeterEmitCounts.get(this) || 0;
        /** @type {unknown} */
        let calledEmitLevel = null;
        const shouldEmitStop = () => !isRestarted();
        try {
            if (!isRestarted()) {
                const emitLevel = /** @type {unknown} */ (this._emitLevel);
                if (!isRestarted() && (micLevelMeterEmitCounts.get(this) || 0) === beforeEmitCount) {
                    if (typeof emitLevel === "function") {
                        calledEmitLevel = emitLevel;
                        if (emitLevel === fallbackEmitLevel) {
                            emitLevel.call(this, 0, shouldEmitStop);
                        } else {
                            emitLevel.call(this, 0);
                        }
                    } else if (typeof fallbackEmitLevel === "function") {
                        calledEmitLevel = fallbackEmitLevel;
                        fallbackEmitLevel.call(this, 0, shouldEmitStop);
                    }
                }
            }
        } catch (error) {
            if (!isRestarted()) {
                errorMediaQuietly("Error in MicLevelMeter stop:", error);
            }
            if (
                !isRestarted() &&
                (micLevelMeterEmitCounts.get(this) || 0) === beforeEmitCount &&
                calledEmitLevel !== fallbackEmitLevel &&
                typeof fallbackEmitLevel === "function"
            ) {
                try {
                    fallbackEmitLevel.call(this, 0, shouldEmitStop);
                } catch (fallbackError) {
                    if (!isRestarted()) {
                        errorMediaQuietly("Error in MicLevelMeter stop:", fallbackError);
                    }
                }
            }
        } finally {
            stoppingMicLevelMeters.delete(this);
            writeTeardownField(() => {
                this.stopping = false;
            });
        }
    }
}

// Frames sent over WebSocket are scaled so their longer side is at most this.
// Gemini downsamples larger images anyway, so full-resolution frames only
// cost bandwidth.
const MAX_FRAME_DIMENSION = 1024;
const FRAME_JPEG_QUALITY = 0.8;

/**
 * @typedef {{
 *   protoRan: boolean,
 *   stoppedStream: unknown,
 *   clearedPreview: unknown,
 * }} FrameSourceDetachOutcome
 */

/** @type {Array<{ source: LiveFrameSource, outcome: FrameSourceDetachOutcome }>} */
const activeFrameSourceDetaches = [];

/**
 * Counts _detach() runs per LiveFrameSource so _attach() and
 * startSendingFrames() detect synchronous re-entrant detaches across
 * callbacks without extra `this.stream` reads on the happy path.
 * @type {WeakMap<object, number>}
 */
const frameSourceDetachCounts = new WeakMap();

/**
 * Counts synthetic frameSourceDetachCounts bumps made for non-delegating
 * `_detach` overrides so delegation checks only report true when
 * LiveFrameSource.prototype._detach itself actually ran.
 * @type {WeakMap<object, number>}
 */
const frameSourceSyntheticDetachCounts = new WeakMap();

/**
 * Returns the count of non-synthetic _detach bumps on a LiveFrameSource so
 * `runFrameSourceDetach(source, ...)` predicates still fall back to
 * `LiveFrameSource.prototype._detach` after an inner synthetic detach bump
 * while skipping fallback when a real detach ran.
 * @param {object} source
 * @returns {number}
 */
function readFrameSourceRealDetachCount(source) {
    return (frameSourceDetachCounts.get(source) || 0) - (frameSourceSyntheticDetachCounts.get(source) || 0);
}

/**
 * Counts _attach() runs per LiveFrameSource so an outer _attach() or
 * startSendingFrames() detects synchronous replacement by a newer _attach().
 * @type {WeakMap<object, number>}
 */
const frameSourceAttachCounts = new WeakMap();

/**
 * Counts stopWebcam()/stopCapture() calls per LiveFrameSource so an in-flight
 * startWebcam()/startCapture() detects supersession even when `this.generation`
 * is non-writable or frozen.
 * @type {WeakMap<object, number>}
 */
const frameSourceStopCounts = new WeakMap();

/**
 * Counts startWebcam()/startCapture() entries per LiveFrameSource so a newer
 * start supersedes an earlier one even if `this.generation` is non-writable.
 * @type {WeakMap<object, number>}
 */
const frameSourceStartCounts = new WeakMap();

/**
 * Counts startSendingFrames() timer-arming entries per LiveFrameSource so a
 * nested startSendingFrames() supersedes the outer arming attempt.
 * @type {WeakMap<object, number>}
 */
const frameSourceTimerArmCounts = new WeakMap();

/**
 * Tracks active LiveFrameSource.startSendingFrames() timer-arming frames so
 * rollback knows which interval handles prototype _detach() already cleared.
 * @type {Array<{ source: LiveFrameSource, clearedIntervals: Set<unknown> }>}
 */
const activeFrameSourceTimerArms = [];

/**
 * Tracks active LiveFrameSource._attach() calls so superseded/error cleanups
 * avoid double-stopping streams or clearing previews that prototype _detach()
 * already released.
 * @type {Array<{ source: LiveFrameSource, stoppedStreams: Set<unknown>, clearedPreviews: Map<unknown, Set<unknown>> }>}
 */
const activeFrameSourceAttaches = [];

/**
 * Clears `previewVideoElement.srcObject` if it still points to `stream`
 * (or, when `clearOnReadError` is true, if reading `srcObject` throws while
 * this call owns the preview slot). When `shouldClearAfterRead` is provided,
 * checks ownership before and after reading `srcObject` so a re-entrant
 * replacement inside the getter is not wiped.
 * @param {HTMLVideoElement | null | undefined} previewVideoElement
 * @param {unknown} stream
 * @param {boolean} [clearOnReadError]
 * @param {(() => boolean) | null} [shouldClearAfterRead]
 */
function clearPreviewSrcObject(previewVideoElement, stream, clearOnReadError = false, shouldClearAfterRead = null) {
    if (!previewVideoElement) return;
    if (shouldClearAfterRead && !shouldClearAfterRead()) return;
    let shouldClear;
    try {
        shouldClear = previewVideoElement.srcObject === stream;
    } catch (error) {
        if (shouldClearAfterRead && !shouldClearAfterRead()) return;
        warnMediaQuietly("Error clearing preview video srcObject:", error);
        shouldClear = Boolean(clearOnReadError);
    }
    if (shouldClear && shouldClearAfterRead && !shouldClearAfterRead()) {
        return;
    }
    if (shouldClear) {
        try {
            previewVideoElement.srcObject = null;
        } catch (error) {
            if (shouldClearAfterRead && !shouldClearAfterRead()) return;
            warnMediaQuietly("Error clearing preview video srcObject:", error);
        }
    }
}

/**
 * Attaches a newly granted stream via `source._attach(stream, sendFrames)` and
 * stops `stream` if an instance `_attach` getter/override throws or is not a
 * function (detaching `source` first if the override already stored `stream`
 * or left `source.stream` unreadable). Aborts and stops only `stream` if a
 * re-entrant attach/detach/stop/start (or `shouldRun()` becoming false) takes
 * ownership while reading or invoking `_attach`.
 * @param {LiveFrameSource} source
 * @param {MediaStream} stream
 * @param {boolean} sendFrames
 * @param {string} label
 * @param {(() => boolean) | null} [shouldRun]
 * @returns {boolean}
 */
function runFrameSourceAttach(source, stream, sendFrames, label, shouldRun = null) {
    const beforeAttachCount = frameSourceAttachCounts.get(source) || 0;
    const beforeDetachCount = frameSourceDetachCounts.get(source) || 0;
    const beforeRealDetachCount = readFrameSourceRealDetachCount(source);
    const beforeStopCount = frameSourceStopCounts.get(source) || 0;
    const beforeStartCount = frameSourceStartCounts.get(source) || 0;
    const isSuperseded = () =>
        (shouldRun ? !shouldRun() : false) ||
        (frameSourceAttachCounts.get(source) || 0) !== beforeAttachCount ||
        (frameSourceDetachCounts.get(source) || 0) !== beforeDetachCount ||
        (frameSourceStopCounts.get(source) || 0) !== beforeStopCount ||
        (frameSourceStartCounts.get(source) || 0) !== beforeStartCount;
    if (isSuperseded()) {
        stopStreamTracks(stream, label, () => false);
        return false;
    }
    const fallback = LiveFrameSource.prototype._attach;
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {any} */ (source)._attach;
        if (isSuperseded()) {
            stopStreamTracks(stream, label, () => false);
            return false;
        }
        if (typeof method !== "function") {
            throw new TypeError("_attach is not a function");
        }
        called = method;
        return method.call(source, stream, sendFrames);
    } catch (error) {
        if (called !== fallback) {
            if (called === null && isSuperseded()) {
                stopStreamTracks(stream, label, () => false);
                return false;
            }
            const attachBeforeRead = frameSourceAttachCounts.get(source) || 0;
            const detachBeforeRead = frameSourceDetachCounts.get(source) || 0;
            const stopBeforeRead = frameSourceStopCounts.get(source) || 0;
            const startBeforeRead = frameSourceStartCounts.get(source) || 0;
            const shouldRunBeforeRead = shouldRun ? shouldRun() : true;
            const delegatedProtoBeforeRead =
                shouldRunBeforeRead &&
                called !== null &&
                attachBeforeRead === beforeAttachCount + 1 &&
                detachBeforeRead === beforeDetachCount &&
                stopBeforeRead === beforeStopCount &&
                startBeforeRead === beforeStartCount;
            if (isSuperseded() && !delegatedProtoBeforeRead) {
                stopStreamTracks(stream, label, () => false);
                return false;
            }
            let currentStream;
            let streamReadable = true;
            try {
                currentStream = source.stream;
            } catch {
                streamReadable = false;
            }
            const changedDuringStreamRead =
                (shouldRunBeforeRead && shouldRun ? !shouldRun() : false) ||
                (frameSourceAttachCounts.get(source) || 0) !== attachBeforeRead ||
                (frameSourceDetachCounts.get(source) || 0) !== detachBeforeRead ||
                (frameSourceStopCounts.get(source) || 0) !== stopBeforeRead ||
                (frameSourceStartCounts.get(source) || 0) !== startBeforeRead;
            if (changedDuringStreamRead) {
                stopStreamTracks(stream, label, () => false);
                return false;
            }
            const ownsStream = streamReadable && currentStream === stream;
            const delegatedProtoOnly = delegatedProtoBeforeRead && ownsStream;
            if (isSuperseded() && !delegatedProtoOnly) {
                if (!ownsStream) {
                    stopStreamTracks(stream, label, () => false);
                }
                return false;
            }
            const shouldDetach = ownsStream || (called !== null && !streamReadable);
            /** @type {FrameSourceDetachOutcome} */
            const outcome = { protoRan: false, stoppedStream: null, clearedPreview: null };
            let stoppedByDetach = false;
            if (shouldDetach) {
                const detachAttachCount = frameSourceAttachCounts.get(source) || 0;
                const sameStreamOwner = () =>
                    (!shouldRun || shouldRun()) &&
                    (frameSourceAttachCounts.get(source) || 0) === detachAttachCount &&
                    (frameSourceStopCounts.get(source) || 0) === beforeStopCount &&
                    (frameSourceStartCounts.get(source) || 0) === beforeStartCount;
                const canStillCleanup = () =>
                    sameStreamOwner() && (frameSourceDetachCounts.get(source) || 0) === beforeDetachCount;
                const canRunDetach = () =>
                    sameStreamOwner() && readFrameSourceRealDetachCount(source) === beforeRealDetachCount;
                const detached = runFrameSourceDetach(source, outcome, canRunDetach);
                if (!detached && canStillCleanup()) {
                    const timerArmBeforeInterval = frameSourceTimerArmCounts.get(source) || 0;
                    const interval = readTeardownField(() => /** @type {unknown} */ (source.interval));
                    const isIntervalStillOwned = () =>
                        canStillCleanup() &&
                        (frameSourceTimerArmCounts.get(source) || 0) === timerArmBeforeInterval;
                    if (isIntervalStillOwned()) {
                        writeTeardownField(() => {
                            source.interval = null;
                        });
                    }
                    if (isIntervalStillOwned()) {
                        clearIntervalQuietly(interval);
                    }
                    if (canStillCleanup()) {
                        writeTeardownField(() => {
                            source.stream = null;
                        });
                    }
                }
                stoppedByDetach = outcome.protoRan
                    ? outcome.stoppedStream === stream
                    : ownsStream && detached;
                const previewVideoElement = sameStreamOwner()
                    ? readTeardownField(() => source.previewVideoElement)
                    : null;
                if (
                    previewVideoElement &&
                    sameStreamOwner() &&
                    !(outcome.stoppedStream === stream && outcome.clearedPreview === previewVideoElement)
                ) {
                    const detachBeforePreview = frameSourceDetachCounts.get(source) || 0;
                    clearPreviewSrcObject(
                        previewVideoElement,
                        stream,
                        !streamReadable,
                        () => sameStreamOwner() && (frameSourceDetachCounts.get(source) || 0) === detachBeforePreview
                    );
                }
            }
            if (!stoppedByDetach) {
                const attachBeforeStop = frameSourceAttachCounts.get(source) || 0;
                const detachBeforeStop = frameSourceDetachCounts.get(source) || 0;
                stopStreamTracks(
                    stream,
                    label,
                    () =>
                        (!shouldRun || shouldRun()) &&
                        (frameSourceAttachCounts.get(source) || 0) === attachBeforeStop &&
                        (frameSourceDetachCounts.get(source) || 0) === detachBeforeStop &&
                        (frameSourceStopCounts.get(source) || 0) === beforeStopCount &&
                        (frameSourceStartCounts.get(source) || 0) === beforeStartCount
                );
            }
            if (shouldRun && !shouldRun()) {
                return false;
            }
        }
        throw error;
    }
}

/**
 * Detaches a frame source, falling back to `LiveFrameSource.prototype._detach`
 * if an instance `_detach` getter/override throws or is not a function, without
 * running the prototype implementation twice. When `shouldRun` is provided,
 * aborts before invoking `_detach`, bumping the fallback counter, or running
 * the prototype fallback if `shouldRun()` becomes false.
 * @param {LiveFrameSource} source
 * @param {FrameSourceDetachOutcome | null} [outcome]
 * @param {(() => boolean) | null} [shouldRun]
 * @param {(() => boolean) | null} [postCallShouldRun]
 * @param {{ onSuperseded?: (() => void) | null } | null} [options]
 * @returns {boolean}
 */
function runFrameSourceDetach(
    source,
    outcome = null,
    shouldRun = null,
    postCallShouldRun = shouldRun,
    options = null
) {
    const onSuperseded = options && typeof options.onSuperseded === "function" ? options.onSuperseded : null;
    if (shouldRun && !shouldRun()) {
        if (onSuperseded) onSuperseded();
        return false;
    }
    const fallback = LiveFrameSource.prototype._detach;
    const beforeDetachCount = frameSourceDetachCounts.get(source) || 0;
    const beforeSyntheticDetachCount = frameSourceSyntheticDetachCounts.get(source) || 0;
    const delegatedToPrototype = () =>
        (frameSourceDetachCounts.get(source) || 0) - beforeDetachCount >
        (frameSourceSyntheticDetachCounts.get(source) || 0) - beforeSyntheticDetachCount;
    /** @type {unknown} */
    let called = null;
    const record = outcome ? { source, outcome } : null;
    if (record) {
        activeFrameSourceDetaches.push(record);
    }
    try {
        try {
            const method = /** @type {any} */ (source)._detach;
            if (
                delegatedToPrototype() ||
                (shouldRun && ((frameSourceDetachCounts.get(source) || 0) !== beforeDetachCount || !shouldRun()))
            ) {
                if (onSuperseded) onSuperseded();
                return false;
            }
            if (typeof method !== "function") {
                throw new TypeError("_detach is not a function");
            }
            called = method;
            method.call(source);
            if (delegatedToPrototype()) {
                return true;
            }
            if (
                postCallShouldRun &&
                ((frameSourceDetachCounts.get(source) || 0) !== beforeDetachCount || !postCallShouldRun())
            ) {
                if (onSuperseded) onSuperseded();
                return false;
            }
            if ((frameSourceDetachCounts.get(source) || 0) === beforeDetachCount) {
                frameSourceDetachCounts.set(source, beforeDetachCount + 1);
                frameSourceSyntheticDetachCounts.set(
                    source,
                    (frameSourceSyntheticDetachCounts.get(source) || 0) + 1
                );
            }
            return true;
        } catch {
            if (delegatedToPrototype() || (shouldRun && !shouldRun())) {
                if (onSuperseded && (called === null || !delegatedToPrototype())) {
                    onSuperseded();
                }
                return false;
            }
            if (called !== fallback && typeof fallback === "function") {
                try {
                    fallback.call(source);
                    return true;
                } catch {
                    // Best effort; never let a teardown failure abort remaining cleanup.
                }
            }
            return false;
        }
    } finally {
        if (record) {
            const idx = activeFrameSourceDetaches.lastIndexOf(record);
            if (idx !== -1) activeFrameSourceDetaches.splice(idx, 1);
        }
    }
}

/**
 * Base class for a local video source (camera or screen) that previews into a
 * <video> element and, in WebSocket mode, sends periodic JPEG frames.
 */
class LiveFrameSource {
    constructor(previewVideoElement, previewCanvasElement) {
        const canvas = previewCanvasElement || null;
        this.previewVideoElement = previewVideoElement || null;
        this.previewCanvasElement = canvas;
        this.ctx = null;
        if (canvas) {
            try {
                const getContext = canvas.getContext;
                if (typeof getContext === "function") {
                    this.ctx = getContext.call(canvas, "2d") || null;
                }
            } catch (error) {
                warnMediaQuietly("Error initializing preview canvas context:", error);
            }
        }
        this.stream = null;
        this.interval = null;
        this.intervalMs = 5000;
        /** @type {(b64JpegData: string) => void} */
        this.onNewFrame = () => {};
        /**
         * Called after the source stopped on its own (camera unplugged, access
         * revoked, the browser's "Stop sharing") and was detached.
         * @type {(track: MediaStreamTrack) => void}
         */
        this.onEnded = () => {};
    }

    /**
     * Shows `stream` in the preview and, if asked, starts sending frames.
     * @returns {boolean} False if a video track was already ended and detached,
     *     or if the source was detached or replaced during attachment.
     */
    _attach(stream, sendFrames) {
        const initialAttachCount = frameSourceAttachCounts.get(this) || 0;
        const initialDetachCount = frameSourceDetachCounts.get(this) || 0;
        const initialRealDetachCount = readFrameSourceRealDetachCount(this);
        const initialStopCount = frameSourceStopCounts.get(this) || 0;
        const initialStartCount = frameSourceStartCounts.get(this) || 0;
        const isSupersededBeforeAttach = () =>
            (frameSourceAttachCounts.get(this) || 0) !== initialAttachCount ||
            (frameSourceDetachCounts.get(this) || 0) !== initialDetachCount ||
            (frameSourceStopCounts.get(this) || 0) !== initialStopCount ||
            (frameSourceStartCounts.get(this) || 0) !== initialStartCount;
        let videoTracks;
        let endedTrack;
        try {
            videoTracks = readStreamTracks(stream, "getVideoTracks");
            if (!isSupersededBeforeAttach()) {
                for (const track of videoTracks) {
                    if (readTrackReadyState(track) === "ended") {
                        endedTrack = track;
                        break;
                    }
                    if (isSupersededBeforeAttach()) {
                        break;
                    }
                }
            }
        } catch (error) {
            stopStreamTracks(stream, "video", () => !isSupersededBeforeAttach());
            if (isSupersededBeforeAttach()) {
                return false;
            }
            throw error;
        }
        if (isSupersededBeforeAttach()) {
            stopStreamTracks(stream, "video", () => false);
            return false;
        }
        if (endedTrack) {
            const isSupersededBeforeEnded = () =>
                (frameSourceAttachCounts.get(this) || 0) !== initialAttachCount ||
                (frameSourceStopCounts.get(this) || 0) !== initialStopCount ||
                (frameSourceStartCounts.get(this) || 0) !== initialStartCount;
            let endedDetachSuperseded = false;
            runFrameSourceDetach(
                this,
                null,
                () =>
                    !isSupersededBeforeEnded() &&
                    readFrameSourceRealDetachCount(this) === initialRealDetachCount,
                undefined,
                {
                    onSuperseded: () => {
                        endedDetachSuperseded = true;
                    },
                }
            );
            const detachCountAfterEnded = frameSourceDetachCounts.get(this) || 0;
            const isEndedOwned = () =>
                !endedDetachSuperseded &&
                !isSupersededBeforeEnded() &&
                detachCountAfterEnded <= initialDetachCount + 1 &&
                (frameSourceDetachCounts.get(this) || 0) === detachCountAfterEnded;
            stopStreamTracks(stream, "video", isEndedOwned);
            invokeMediaCallbackIf(this, "onEnded", isEndedOwned, endedTrack);
            return false;
        }
        const attachCount = initialAttachCount + 1;
        frameSourceAttachCounts.set(this, attachCount);
        const detachCount = initialDetachCount;
        const realDetachCount = initialRealDetachCount;
        const stopCount = initialStopCount;
        const isSupersededOrDetached = () =>
            (frameSourceDetachCounts.get(this) || 0) !== detachCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
            (frameSourceStopCounts.get(this) || 0) !== stopCount;
        const isSupersededByNonSyntheticDetach = () =>
            readFrameSourceRealDetachCount(this) !== realDetachCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
            (frameSourceStopCounts.get(this) || 0) !== stopCount;
        /** @type {{ source: LiveFrameSource, stoppedStreams: Set<unknown>, clearedPreviews: Map<unknown, Set<unknown>> }} */
        const attachRecord = { source: this, stoppedStreams: new Set(), clearedPreviews: new Map() };
        activeFrameSourceAttaches.push(attachRecord);
        let streamAttempted = false;
        /** @type {HTMLVideoElement | null | undefined} */
        let previewVideoElement = null;
        let previewAttempted = false;
        const cleanupSuperseded = (forceReplaced = false) => {
            const isReplacedByNewAttach = () =>
                forceReplaced || (frameSourceAttachCounts.get(this) || 0) !== attachCount;
            if (!isReplacedByNewAttach()) {
                const detachBeforeStreamRead = frameSourceDetachCounts.get(this) || 0;
                const stopBeforeStreamRead = frameSourceStopCounts.get(this) || 0;
                const streamState = readOwnedFieldState(() => this.stream, stream);
                if (
                    !isReplacedByNewAttach() &&
                    (frameSourceDetachCounts.get(this) || 0) === detachBeforeStreamRead &&
                    (frameSourceStopCounts.get(this) || 0) === stopBeforeStreamRead &&
                    (streamState === "match" || streamState === "unreadable")
                ) {
                    writeTeardownField(() => {
                        this.stream = null;
                    });
                }
            }
            if (previewAttempted && previewVideoElement && !isReplacedByNewAttach()) {
                const detachBeforePreview = frameSourceDetachCounts.get(this) || 0;
                const stopBeforePreview = frameSourceStopCounts.get(this) || 0;
                const previewClearedByDetach = Boolean(
                    attachRecord.clearedPreviews.get(stream)?.has(previewVideoElement)
                );
                clearPreviewSrcObject(
                    previewVideoElement,
                    stream,
                    !isReplacedByNewAttach() && !previewClearedByDetach,
                    () =>
                        !isReplacedByNewAttach() &&
                        (frameSourceDetachCounts.get(this) || 0) === detachBeforePreview &&
                        (frameSourceStopCounts.get(this) || 0) === stopBeforePreview
                );
            }
            if (!attachRecord.stoppedStreams.has(stream)) {
                stopStreamTracks(stream, "video", () => false);
            }
        };
        try {
            streamAttempted = true;
            this.stream = stream;
            if (isSupersededOrDetached()) {
                cleanupSuperseded();
                return false;
            }
            previewVideoElement = this.previewVideoElement;
            if (isSupersededOrDetached()) {
                cleanupSuperseded();
                return false;
            }
            if (previewVideoElement) {
                previewAttempted = true;
                previewVideoElement.srcObject = stream;
                if (isSupersededOrDetached()) {
                    cleanupSuperseded();
                    return false;
                }
            }
            if (sendFrames) {
                const startSendingFrames = this.startSendingFrames;
                if (isSupersededOrDetached()) {
                    cleanupSuperseded();
                    return false;
                }
                startSendingFrames.call(this);
                if (isSupersededOrDetached()) {
                    cleanupSuperseded();
                    return false;
                }
            }
            onTrackEnded(videoTracks, (track) => {
                const startCountAtEnded = frameSourceStartCounts.get(this) || 0;
                const isTrackOwned = () =>
                    !isSupersededOrDetached() &&
                    (frameSourceStartCounts.get(this) || 0) === startCountAtEnded &&
                    readTeardownField(() => this.stream) === stream &&
                    !isSupersededOrDetached() &&
                    (frameSourceStartCounts.get(this) || 0) === startCountAtEnded;
                if (!isTrackOwned()) {
                    return; // Already replaced or stopped.
                }
                const canRunTrackDetach = () =>
                    !isSupersededByNonSyntheticDetach() &&
                    (frameSourceStartCounts.get(this) || 0) === startCountAtEnded &&
                    readTeardownField(() => this.stream) === stream &&
                    !isSupersededByNonSyntheticDetach() &&
                    (frameSourceStartCounts.get(this) || 0) === startCountAtEnded;
                const detached = runFrameSourceDetach(
                    this,
                    null,
                    canRunTrackDetach,
                    () =>
                        !isSupersededByNonSyntheticDetach() &&
                        (frameSourceStartCounts.get(this) || 0) === startCountAtEnded &&
                        readOwnedFieldState(() => this.stream, stream) !== "replaced" &&
                        !isSupersededByNonSyntheticDetach() &&
                        (frameSourceStartCounts.get(this) || 0) === startCountAtEnded
                );
                if (!detached) {
                    return;
                }
                const detachCountAfterEnded = frameSourceDetachCounts.get(this) || 0;
                invokeMediaCallbackIf(
                    this,
                    "onEnded",
                    () =>
                        detachCountAfterEnded <= detachCount + 1 &&
                        (frameSourceAttachCounts.get(this) || 0) === attachCount &&
                        (frameSourceDetachCounts.get(this) || 0) === detachCountAfterEnded &&
                        (frameSourceStopCounts.get(this) || 0) === stopCount &&
                        (frameSourceStartCounts.get(this) || 0) === startCountAtEnded &&
                        readOwnedFieldState(() => this.stream, stream) !== "replaced" &&
                        (frameSourceAttachCounts.get(this) || 0) === attachCount &&
                        (frameSourceDetachCounts.get(this) || 0) === detachCountAfterEnded &&
                        (frameSourceStopCounts.get(this) || 0) === stopCount &&
                        (frameSourceStartCounts.get(this) || 0) === startCountAtEnded,
                    track
                );
            });
            if (isSupersededOrDetached()) {
                cleanupSuperseded();
                return false;
            }
            const streamStateAfterAttach = readOwnedFieldState(() => this.stream, stream);
            if (isSupersededOrDetached()) {
                cleanupSuperseded();
                return false;
            }
            if (streamStateAfterAttach === "empty") {
                runFrameSourceDetach(this, null, () => !isSupersededByNonSyntheticDetach());
                cleanupSuperseded();
                return false;
            }
            if (streamStateAfterAttach === "replaced") {
                cleanupSuperseded(true);
                return false;
            }
        } catch (error) {
            if (isSupersededOrDetached()) {
                cleanupSuperseded();
                return false;
            }
            const detachCountInCatch = frameSourceDetachCounts.get(this) || 0;
            const realDetachCountInCatch = readFrameSourceRealDetachCount(this);
            const stopCountInCatch = frameSourceStopCounts.get(this) || 0;
            const isCatchDetachOwned = () =>
                (frameSourceAttachCounts.get(this) || 0) === attachCount &&
                (frameSourceDetachCounts.get(this) || 0) === detachCountInCatch &&
                (frameSourceStopCounts.get(this) || 0) === stopCountInCatch;
            const canRunCatchDetach = () =>
                (frameSourceAttachCounts.get(this) || 0) === attachCount &&
                readFrameSourceRealDetachCount(this) === realDetachCountInCatch &&
                (frameSourceStopCounts.get(this) || 0) === stopCountInCatch;
            let currentStream;
            let streamReadable = true;
            try {
                currentStream = this.stream;
            } catch {
                streamReadable = false;
            }
            const replacedByNewAttach = (frameSourceAttachCounts.get(this) || 0) !== attachCount;
            const ownsStream = streamReadable && currentStream === stream;
            const streamReplaced =
                replacedByNewAttach || (streamReadable && Boolean(currentStream) && currentStream !== stream);
            const shouldDetach =
                ownsStream || (!replacedByNewAttach && streamAttempted && (!streamReadable || !currentStream));
            /** @type {FrameSourceDetachOutcome} */
            const outcome = { protoRan: false, stoppedStream: null, clearedPreview: null };
            let stoppedByDetach = false;
            if (shouldDetach && isCatchDetachOwned()) {
                const detached = runFrameSourceDetach(this, outcome, canRunCatchDetach);
                if (!detached && isCatchDetachOwned()) {
                    const timerArmBeforeInterval = frameSourceTimerArmCounts.get(this) || 0;
                    const interval = readTeardownField(() => /** @type {unknown} */ (this.interval));
                    const isIntervalStillOwned = () =>
                        isCatchDetachOwned() &&
                        (frameSourceTimerArmCounts.get(this) || 0) === timerArmBeforeInterval;
                    if (isIntervalStillOwned()) {
                        writeTeardownField(() => {
                            this.interval = null;
                        });
                    }
                    if (isIntervalStillOwned()) {
                        clearIntervalQuietly(interval);
                    }
                    if (isCatchDetachOwned()) {
                        writeTeardownField(() => {
                            this.stream = null;
                        });
                    }
                }
                stoppedByDetach = outcome.protoRan
                    ? outcome.stoppedStream === stream
                    : ownsStream && detached;
            }
            if (
                previewAttempted &&
                !(outcome.stoppedStream === stream && outcome.clearedPreview === previewVideoElement)
            ) {
                const detachBeforePreview = frameSourceDetachCounts.get(this) || 0;
                const stopBeforePreview = frameSourceStopCounts.get(this) || 0;
                const previewClearedByDetach = Boolean(
                    attachRecord.clearedPreviews.get(stream)?.has(previewVideoElement)
                );
                const replacedAfterDetach =
                    streamReplaced || (frameSourceAttachCounts.get(this) || 0) !== attachCount;
                clearPreviewSrcObject(
                    previewVideoElement,
                    stream,
                    !replacedAfterDetach && !previewClearedByDetach,
                    () =>
                        !streamReplaced &&
                        (frameSourceAttachCounts.get(this) || 0) === attachCount &&
                        (frameSourceDetachCounts.get(this) || 0) === detachBeforePreview &&
                        (frameSourceStopCounts.get(this) || 0) === stopBeforePreview
                );
            }
            if (!stoppedByDetach && !attachRecord.stoppedStreams.has(stream)) {
                const detachBeforeStop = frameSourceDetachCounts.get(this) || 0;
                stopStreamTracks(
                    stream,
                    "video",
                    () =>
                        !streamReplaced &&
                        (frameSourceAttachCounts.get(this) || 0) === attachCount &&
                        (frameSourceDetachCounts.get(this) || 0) === detachBeforeStop &&
                        (frameSourceStopCounts.get(this) || 0) === stopCountInCatch
                );
            }
            throw error;
        } finally {
            const idx = activeFrameSourceAttaches.lastIndexOf(attachRecord);
            if (idx !== -1) activeFrameSourceAttaches.splice(idx, 1);
        }
        return true;
    }

    /**
     * Sends JPEG frames every intervalMs from the running source, e.g. one
     * started for WebRTC when media moves to the WebSocket. No-op if stopped.
     */
    startSendingFrames() {
        // Track stop/detach/attach/timer-arm counts (not start counts or
        // prompt generation): LiveScreenManager.startCapture() bumps start
        // count and generation while the picker is open, and cancelling that
        // re-pick intentionally keeps the running share and its frame timer.
        const detachCount = frameSourceDetachCounts.get(this) || 0;
        const attachCount = frameSourceAttachCounts.get(this) || 0;
        const stopCount = frameSourceStopCounts.get(this) || 0;
        const armBefore = frameSourceTimerArmCounts.get(this) || 0;
        const isEntrySuperseded = () =>
            (frameSourceDetachCounts.get(this) || 0) !== detachCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
            (frameSourceStopCounts.get(this) || 0) !== stopCount ||
            (frameSourceTimerArmCounts.get(this) || 0) !== armBefore;
        const stream = this.stream;
        if (!stream || isEntrySuperseded()) return;
        const interval = this.interval;
        if (interval !== null && interval !== undefined) return;
        if (isEntrySuperseded()) return;
        const armCount = armBefore + 1;
        frameSourceTimerArmCounts.set(this, armCount);
        const isOwned = () =>
            (frameSourceDetachCounts.get(this) || 0) === detachCount &&
            (frameSourceAttachCounts.get(this) || 0) === attachCount &&
            (frameSourceStopCounts.get(this) || 0) === stopCount &&
            (frameSourceTimerArmCounts.get(this) || 0) === armCount;
        const intervalMs = parseIntervalMs(this.intervalMs, VIDEO_INTERVAL_MS);
        if (!isOwned()) return;
        this.intervalMs = intervalMs;
        if (!isOwned()) return;
        /** @type {{ source: LiveFrameSource, clearedIntervals: Set<unknown> }} */
        const armRecord = { source: this, clearedIntervals: new Set() };
        activeFrameSourceTimerArms.push(armRecord);
        let intervalDisarmed = false;
        const isIntervalOwned = () => !intervalDisarmed && isOwned();
        const rollbackInterval = (targetInterval) => {
            intervalDisarmed = true;
            const isIntervalReplaced = () =>
                (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
                (frameSourceTimerArmCounts.get(this) || 0) !== armCount;
            if (!isIntervalReplaced()) {
                const intervalState = readOwnedFieldState(
                    () => /** @type {unknown} */ (this.interval),
                    targetInterval
                );
                if (!isIntervalReplaced()) {
                    const streamState =
                        intervalState === "unreadable" ? readOwnedFieldState(() => this.stream, stream) : "empty";
                    const alreadyCleared = armRecord.clearedIntervals.has(targetInterval);
                    if (
                        !isIntervalReplaced() &&
                        (intervalState === "match" ||
                            (intervalState === "unreadable" && streamState !== "replaced" && !alreadyCleared))
                    ) {
                        writeTeardownField(() => {
                            this.interval = null;
                        });
                    }
                }
            }
            if (!armRecord.clearedIntervals.has(targetInterval)) {
                clearIntervalQuietly(targetInterval);
            }
        };
        try {
            /** @type {ReturnType<typeof setInterval>} */
            let nextInterval;
            try {
                nextInterval = setInterval(() => {
                    if (!isIntervalOwned()) return;
                    invokeMediaCallbackIf(this, "newFrame", isIntervalOwned);
                }, intervalMs);
            } catch (error) {
                intervalDisarmed = true;
                throw error;
            }
            if (!isOwned()) {
                intervalDisarmed = true;
                clearIntervalQuietly(nextInterval);
                return;
            }
            try {
                this.interval = nextInterval;
            } catch (error) {
                intervalDisarmed = true;
                rollbackInterval(nextInterval);
                throw error;
            }
            if (!isOwned()) {
                intervalDisarmed = true;
                rollbackInterval(nextInterval);
            }
        } finally {
            const idx = activeFrameSourceTimerArms.lastIndexOf(armRecord);
            if (idx !== -1) activeFrameSourceTimerArms.splice(idx, 1);
        }
    }

    _detach() {
        const nextDetachCount = (frameSourceDetachCounts.get(this) || 0) + 1;
        frameSourceDetachCounts.set(this, nextDetachCount);
        const attachCount = frameSourceAttachCounts.get(this) || 0;
        const timerArmCount = frameSourceTimerArmCounts.get(this) || 0;
        const isSuperseded = () =>
            (frameSourceDetachCounts.get(this) || 0) !== nextDetachCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
            (frameSourceTimerArmCounts.get(this) || 0) !== timerArmCount;
        /** @type {FrameSourceDetachOutcome | null} */
        let activeOutcome = null;
        for (let i = activeFrameSourceDetaches.length - 1; i >= 0; i--) {
            if (activeFrameSourceDetaches[i].source === this) {
                activeOutcome = activeFrameSourceDetaches[i].outcome;
                activeOutcome.protoRan = true;
                break;
            }
        }
        /** @type {unknown} */
        let interval = null;
        if (!isSuperseded()) {
            const readInterval = readTeardownField(() => /** @type {unknown} */ (this.interval));
            if (!isSuperseded()) {
                interval = readInterval;
            }
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.interval = null;
            });
        }
        if (interval !== null && interval !== undefined) {
            for (const arm of activeFrameSourceTimerArms) {
                if (arm.source === this) {
                    arm.clearedIntervals.add(interval);
                }
            }
        }
        clearIntervalQuietly(interval);
        if (isSuperseded()) return;
        /** @type {MediaStream | null} */
        let stream = null;
        const readStream = readTeardownField(() => this.stream);
        if (!isSuperseded()) {
            stream = readStream;
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.stream = null;
            });
        }
        if (!stream) return;
        const previewVideoElement = isSuperseded()
            ? null
            : readTeardownField(() => this.previewVideoElement);
        if (previewVideoElement && !isSuperseded()) {
            clearPreviewSrcObject(previewVideoElement, stream, true, () => !isSuperseded());
            if (!isSuperseded()) {
                for (const attach of activeFrameSourceAttaches) {
                    if (attach.source === this) {
                        let cleared = attach.clearedPreviews.get(stream);
                        if (!cleared) {
                            cleared = new Set();
                            attach.clearedPreviews.set(stream, cleared);
                        }
                        cleared.add(previewVideoElement);
                    }
                }
                if (activeOutcome) {
                    activeOutcome.clearedPreview = previewVideoElement;
                }
            }
        }
        stopStreamTracks(stream, "video", () => !isSuperseded());
        for (const attach of activeFrameSourceAttaches) {
            if (attach.source === this) {
                attach.stoppedStreams.add(stream);
            }
        }
        if (activeOutcome) {
            activeOutcome.stoppedStream = stream;
        }
    }

    /** @returns {string} A base64 JPEG of the current frame, or "" if none. */
    captureFrameB64() {
        const detachCount = frameSourceDetachCounts.get(this) || 0;
        const attachCount = frameSourceAttachCounts.get(this) || 0;
        const stopCount = frameSourceStopCounts.get(this) || 0;
        const isSuperseded = () =>
            (frameSourceDetachCounts.get(this) || 0) !== detachCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
            (frameSourceStopCounts.get(this) || 0) !== stopCount;
        try {
            const video = this.previewVideoElement;
            if (isSuperseded()) return "";
            const canvas = this.previewCanvasElement;
            if (isSuperseded()) return "";
            const ctx = this.ctx;
            if (isSuperseded()) return "";
            if (!this.stream || isSuperseded() || !ctx || !canvas || !video) {
                return "";
            }
            const videoWidth = video.videoWidth;
            if (isSuperseded()) return "";
            const videoHeight = video.videoHeight;
            if (
                isSuperseded() ||
                !Number.isFinite(videoWidth) ||
                videoWidth <= 0 ||
                !Number.isFinite(videoHeight) ||
                videoHeight <= 0
            ) {
                return "";
            }
            const drawImage = ctx.drawImage;
            if (isSuperseded() || typeof drawImage !== "function") {
                return "";
            }
            const toDataURL = canvas.toDataURL;
            if (isSuperseded() || typeof toDataURL !== "function") {
                return "";
            }

            const scale = Math.min(1, MAX_FRAME_DIMENSION / Math.max(videoWidth, videoHeight));
            const width = Math.max(1, Math.round(videoWidth * scale));
            const height = Math.max(1, Math.round(videoHeight * scale));
            canvas.width = width;
            if (isSuperseded()) return "";
            canvas.height = height;
            if (isSuperseded()) return "";
            drawImage.call(ctx, video, 0, 0, width, height);
            if (isSuperseded()) return "";
            const dataUrl = toDataURL.call(canvas, "image/jpeg", FRAME_JPEG_QUALITY);
            if (isSuperseded() || typeof dataUrl !== "string") return "";
            const comma = dataUrl.indexOf(",");
            return comma === -1 ? "" : dataUrl.slice(comma + 1).trim();
        } catch (error) {
            if (isSuperseded()) return "";
            errorMediaQuietly("Error capturing video frame:", error);
            return "";
        }
    }

    newFrame() {
        const detachCount = frameSourceDetachCounts.get(this) || 0;
        const attachCount = frameSourceAttachCounts.get(this) || 0;
        const stopCount = frameSourceStopCounts.get(this) || 0;
        let superseded = false;
        const isSuperseded = () => {
            if (superseded) return true;
            if (
                (frameSourceDetachCounts.get(this) || 0) !== detachCount ||
                (frameSourceAttachCounts.get(this) || 0) !== attachCount ||
                (frameSourceStopCounts.get(this) || 0) !== stopCount
            ) {
                superseded = true;
                return true;
            }
            return false;
        };
        let frameData;
        try {
            const captureFrame = this.captureFrameB64;
            if (isSuperseded() || typeof captureFrame !== "function") return;
            frameData = captureFrame.call(this);
        } catch (error) {
            if (isSuperseded()) return;
            errorMediaQuietly("Error capturing video frame:", error);
            return;
        }
        if (typeof frameData === "string") {
            if (!isSuperseded() && frameData) {
                invokeMediaCallbackIf(this, "onNewFrame", () => !isSuperseded(), frameData);
            }
            return;
        }
        if (frameData && (typeof frameData === "object" || typeof frameData === "function")) {
            if (isSuperseded()) {
                suppressNativePromiseRejection(frameData);
                return;
            }
            try {
                const then = /** @type {{then?: unknown}} */ (frameData).then;
                if (isSuperseded()) {
                    suppressNativePromiseRejection(frameData);
                    return;
                }
                /** @param {unknown} error */
                const logFrameError = (error) => {
                    if (isSuperseded()) return;
                    errorMediaQuietly("Error capturing video frame:", error);
                };
                const isNativeThen =
                    typeof then === "function" &&
                    (then === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(frameData, then));
                if (isNativeThen) {
                    /** @type {unknown} */
                    let attachError;
                    let hasAttachError = false;
                    if (
                        !attachMediaNativePromiseHandlers(frameData, () => {}, logFrameError, {
                            shouldRetry: () => !isSuperseded(),
                            onAfterAttach: () => {
                                isSuperseded();
                            },
                            onError: (error) => {
                                hasAttachError = true;
                                attachError = error;
                            },
                        })
                    ) {
                        const supersededBeforeSuppress = isSuperseded();
                        suppressNativePromiseRejection(frameData, isSuperseded);
                        if (supersededBeforeSuppress || isSuperseded()) return;
                        errorMediaQuietly(
                            "Error capturing video frame:",
                            hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers")
                        );
                    }
                } else if (typeof then === "function") {
                    const chained = then.call(frameData, () => {}, logFrameError);
                    const observeSuperseded = () => {
                        isSuperseded();
                    };
                    observeSuperseded();
                    suppressNativePromiseRejection(frameData, observeSuperseded);
                    if (chained !== frameData) {
                        suppressNativePromiseRejection(chained, observeSuperseded);
                    }
                } else if (
                    !attachMediaNativePromiseHandlers(frameData, () => {}, logFrameError, {
                        shouldRetry: () => !isSuperseded(),
                        onAfterAttach: () => {
                            isSuperseded();
                        },
                    })
                ) {
                    // Non-Promise value or hostile constructor: fall back to no-op suppression.
                    isSuperseded();
                    suppressNativePromiseRejection(frameData, isSuperseded);
                }
            } catch (error) {
                const supersededBeforeSuppress = isSuperseded();
                suppressNativePromiseRejection(frameData, isSuperseded);
                if (supersededBeforeSuppress || isSuperseded()) return;
                errorMediaQuietly("Error capturing video frame:", error);
            }
        }
    }
}

class LiveVideoManager extends LiveFrameSource {
    constructor(previewVideoElement, previewCanvasElement) {
        super(previewVideoElement, previewCanvasElement);
        this.deviceId = null;
        this.generation = 0;
    }

    /**
     * Opens the camera. Throws if the camera can't be opened, unless
     * stopWebcam() ran while waiting for it.
     * @param {{sendFrames?: boolean} | null} [options] - sendFrames: send JPEG frames
     *     every intervalMs (WebSocket mode).
     * @returns {Promise<boolean>} True if a camera stream is attached (including
     *     when already started), false if stopWebcam() ran while waiting or the
     *     video track had already ended.
     */
    async startWebcam(options = {}) {
        const entryStopCount = frameSourceStopCounts.get(this) || 0;
        const entryAttachCount = frameSourceAttachCounts.get(this) || 0;
        const entryStartCount = frameSourceStartCounts.get(this) || 0;
        const isInitialDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        const isEntrySuperseded = () =>
            (frameSourceStopCounts.get(this) || 0) !== entryStopCount ||
            (frameSourceStartCounts.get(this) || 0) !== entryStartCount ||
            (frameSourceAttachCounts.get(this) || 0) !== entryAttachCount ||
            isInitialDataGenerationChanged();
        const sendFrames = readBooleanOption(options, "sendFrames", true);
        if (isEntrySuperseded()) {
            return false;
        }
        let existingStream;
        try {
            existingStream = this.stream;
        } catch (error) {
            if (isEntrySuperseded()) {
                return false;
            }
            throw error;
        }
        if (isEntrySuperseded()) {
            return false;
        }
        if (existingStream) {
            return true; // Already started
        }
        const stopCount = entryStopCount;
        const attachCount = entryAttachCount;
        const startCount = entryStartCount + 1;
        frameSourceStartCounts.set(this, startCount);
        const isSupersededByLifecycle = () =>
            (frameSourceStopCounts.get(this) || 0) !== stopCount ||
            (frameSourceStartCounts.get(this) || 0) !== startCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount;
        let generation;
        try {
            generation = claimMediaGeneration(this, "generation", () => !isSupersededByLifecycle());
        } catch (error) {
            if (isSupersededByLifecycle()) {
                return false;
            }
            throw error;
        }
        if (isSupersededByLifecycle()) {
            return false;
        }
        const generationHadOwnData = hasOwnDataProperty(this, "generation");
        let supersededByGeneration = false;
        const isDataGenerationChanged = () => {
            if (!supersededByGeneration && isOwnDataFieldChanged(this, "generation", generation, generationHadOwnData)) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isOwned = () => !isSupersededByLifecycle() && !isDataGenerationChanged();
        const observeGenerationSuperseded = () => {
            if (!isOwned()) return true;
            let changed = false;
            try {
                changed = !isSameMediaGeneration(generation, this.generation);
            } catch {
                // Treat unreadable generation as still current so the error surfaces.
            }
            if (changed || !isOwned()) {
                supersededByGeneration = true;
                return true;
            }
            return false;
        };
        let stream;
        let streamPromise;
        try {
            const deviceId = this.deviceId;
            if (!isOwned()) {
                return false;
            }
            if (!isSameMediaGeneration(generation, this.generation)) {
                supersededByGeneration = true;
                return false;
            }
            if (!isOwned()) {
                return false;
            }
            const nav = navigator;
            if (!isOwned()) {
                return false;
            }
            const mediaDevices = nav.mediaDevices;
            if (!isOwned()) {
                return false;
            }
            const getUserMedia = mediaDevices.getUserMedia;
            if (!isOwned()) {
                return false;
            }
            streamPromise = getUserMedia.call(mediaDevices, {
                video: deviceId ? { deviceId: { exact: deviceId } } : true,
            });
            const streamResult = await awaitOwnedMediaValue(streamPromise, isOwned, {
                fallbackNativePromise: true,
                observeSuperseded: observeGenerationSuperseded,
                onSupersededValue: (lateStream) => {
                    stopStreamTracks(
                        /** @type {MediaStream | null | undefined} */ (lateStream),
                        "video",
                        () => false
                    );
                },
            });
            if (streamResult.superseded) {
                return false;
            }
            stream = /** @type {MediaStream} */ (streamResult.value);
        } catch (error) {
            isDataGenerationChanged();
            const hasStreamPromise =
                Boolean(streamPromise) && (typeof streamPromise === "object" || typeof streamPromise === "function");
            if (hasStreamPromise) {
                observeGenerationSuperseded();
            }
            suppressNativePromiseRejection(streamPromise, observeGenerationSuperseded);
            // Abandoned (e.g. by a device change); the caller would stop the newer camera.
            if (observeGenerationSuperseded()) return false;
            throw error;
        }
        if (!isOwned()) {
            stopStreamTracks(stream, "video", () => false);
            return false;
        }
        let currentGeneration;
        try {
            currentGeneration = this.generation;
        } catch (error) {
            isDataGenerationChanged();
            stopStreamTracks(stream, "video", isOwned);
            if (!isOwned()) return false;
            throw error;
        }
        if (!isOwned() || !isSameMediaGeneration(generation, currentGeneration)) {
            supersededByGeneration = true;
            // stopWebcam() was called while waiting for the camera.
            stopStreamTracks(stream, "video", () => false);
            return false;
        }
        return runFrameSourceAttach(
            this,
            stream,
            sendFrames,
            "video",
            () =>
                (frameSourceStopCounts.get(this) || 0) === stopCount &&
                (frameSourceStartCounts.get(this) || 0) === startCount &&
                !isDataGenerationChanged()
        );
    }

    stopWebcam() {
        const stopCount = (frameSourceStopCounts.get(this) || 0) + 1;
        frameSourceStopCounts.set(this, stopCount);
        const startCount = frameSourceStartCounts.get(this) || 0;
        const attachCount = frameSourceAttachCounts.get(this) || 0;
        const detachCount = frameSourceDetachCounts.get(this) || 0;
        const realDetachCount = readFrameSourceRealDetachCount(this);
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isStopCurrent = () =>
            (frameSourceStopCounts.get(this) || 0) === stopCount &&
            (frameSourceStartCounts.get(this) || 0) === startCount &&
            (frameSourceAttachCounts.get(this) || 0) === attachCount &&
            (frameSourceDetachCounts.get(this) || 0) === detachCount &&
            !isGenerationSuperseded();
        const canRunStopDetach = () =>
            (frameSourceStopCounts.get(this) || 0) === stopCount &&
            (frameSourceStartCounts.get(this) || 0) === startCount &&
            (frameSourceAttachCounts.get(this) || 0) === attachCount &&
            readFrameSourceRealDetachCount(this) === realDetachCount &&
            !isGenerationSuperseded();
        bumpMediaGeneration(this, "generation", isStopCurrent);
        isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        if (isStopCurrent()) {
            runFrameSourceDetach(this, null, canRunStopDetach);
        }
    }
}

class LiveScreenManager extends LiveFrameSource {
    constructor(previewVideoElement, previewCanvasElement) {
        super(previewVideoElement, previewCanvasElement);
        this.generation = 0;
    }

    /**
     * Asks the user for a screen to share. Throws if they cancel.
     * @param {{sendFrames?: boolean} | null} [options] - See LiveVideoManager.startWebcam.
     * @returns {Promise<boolean>} False if stopCapture() or a newer
     *     startCapture() ran while the picker was open, or the picked video
     *     track had already ended; the pick, or the picker's failure, is dropped.
     */
    async startCapture(options = {}) {
        const entryStopCount = frameSourceStopCounts.get(this) || 0;
        const entryAttachCount = frameSourceAttachCounts.get(this) || 0;
        const entryStartCount = frameSourceStartCounts.get(this) || 0;
        const isInitialDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        const isEntrySuperseded = () =>
            (frameSourceStopCounts.get(this) || 0) !== entryStopCount ||
            (frameSourceStartCounts.get(this) || 0) !== entryStartCount ||
            (frameSourceAttachCounts.get(this) || 0) !== entryAttachCount ||
            isInitialDataGenerationChanged();
        const sendFrames = readBooleanOption(options, "sendFrames", true);
        if (isEntrySuperseded()) {
            return false;
        }
        const stopCount = entryStopCount;
        const attachCount = entryAttachCount;
        const startCount = entryStartCount + 1;
        frameSourceStartCounts.set(this, startCount);
        const isSupersededByLifecycle = () =>
            (frameSourceStopCounts.get(this) || 0) !== stopCount ||
            (frameSourceStartCounts.get(this) || 0) !== startCount ||
            (frameSourceAttachCounts.get(this) || 0) !== attachCount;
        let generation;
        try {
            generation = claimMediaGeneration(this, "generation", () => !isSupersededByLifecycle());
        } catch (error) {
            if (isSupersededByLifecycle()) {
                return false;
            }
            throw error;
        }
        if (isSupersededByLifecycle()) {
            return false;
        }
        const generationHadOwnData = hasOwnDataProperty(this, "generation");
        let supersededByGeneration = false;
        const isDataGenerationChanged = () => {
            if (!supersededByGeneration && isOwnDataFieldChanged(this, "generation", generation, generationHadOwnData)) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isOwned = () => !isSupersededByLifecycle() && !isDataGenerationChanged();
        const observeGenerationSuperseded = () => {
            if (!isOwned()) return true;
            let changed = false;
            try {
                changed = !isSameMediaGeneration(generation, this.generation);
            } catch {
                // Treat unreadable generation as still current so the error surfaces.
            }
            if (changed || !isOwned()) {
                supersededByGeneration = true;
                return true;
            }
            return false;
        };
        let stream;
        let streamPromise;
        try {
            const nav = navigator;
            if (!isOwned()) {
                return false;
            }
            const mediaDevices = nav.mediaDevices;
            if (!isOwned()) {
                return false;
            }
            const getDisplayMedia = mediaDevices.getDisplayMedia;
            if (!isOwned()) {
                return false;
            }
            streamPromise = getDisplayMedia.call(mediaDevices);
            const streamResult = await awaitOwnedMediaValue(streamPromise, isOwned, {
                fallbackNativePromise: true,
                observeSuperseded: observeGenerationSuperseded,
                onSupersededValue: (lateStream) => {
                    stopStreamTracks(
                        /** @type {MediaStream | null | undefined} */ (lateStream),
                        "screen",
                        () => false
                    );
                },
            });
            if (streamResult.superseded) {
                return false;
            }
            stream = /** @type {MediaStream} */ (streamResult.value);
        } catch (error) {
            isDataGenerationChanged();
            const hasStreamPromise =
                Boolean(streamPromise) && (typeof streamPromise === "object" || typeof streamPromise === "function");
            if (hasStreamPromise) {
                observeGenerationSuperseded();
            }
            suppressNativePromiseRejection(streamPromise, observeGenerationSuperseded);
            if (observeGenerationSuperseded()) return false;
            throw error;
        }
        if (!isOwned()) {
            stopStreamTracks(stream, "screen", () => false);
            return false;
        }
        let currentGeneration;
        try {
            currentGeneration = this.generation;
        } catch (error) {
            isDataGenerationChanged();
            stopStreamTracks(stream, "screen", isOwned);
            if (!isOwned()) return false;
            throw error;
        }
        if (!isOwned() || !isSameMediaGeneration(generation, currentGeneration)) {
            supersededByGeneration = true;
            // The session ended (or the camera took over) during the picker.
            stopStreamTracks(stream, "screen", () => false);
            return false;
        }
        // A share already running is replaced; fall back to prototype._detach
        // if an override throws, without leaking the newly picked stream.
        const fallbackDetach = LiveFrameSource.prototype._detach;
        const beforeDetachCount = frameSourceDetachCounts.get(this) || 0;
        const beforeSyntheticDetachCount = frameSourceSyntheticDetachCounts.get(this) || 0;
        const delegatedDetachToPrototype = () =>
            (frameSourceDetachCounts.get(this) || 0) - beforeDetachCount >
            (frameSourceSyntheticDetachCounts.get(this) || 0) - beforeSyntheticDetachCount;
        /** @type {unknown} */
        let calledDetach = null;
        try {
            const detach = /** @type {any} */ (this)._detach;
            if (!isOwned()) {
                stopStreamTracks(stream, "screen", () => false);
                return false;
            }
            if (typeof detach !== "function") {
                throw new TypeError("_detach is not a function");
            }
            calledDetach = detach;
            detach.call(this);
            if (isOwned() && (frameSourceDetachCounts.get(this) || 0) === beforeDetachCount) {
                frameSourceDetachCounts.set(this, beforeDetachCount + 1);
                frameSourceSyntheticDetachCounts.set(
                    this,
                    (frameSourceSyntheticDetachCounts.get(this) || 0) + 1
                );
            }
        } catch (error) {
            let superseded = !isOwned();
            if (!superseded) {
                try {
                    superseded = !isSameMediaGeneration(generation, this.generation);
                } catch {
                    // Treat unreadable generation as still current so fallback cleanup and error run.
                }
                if (superseded) {
                    supersededByGeneration = true;
                } else {
                    superseded = !isOwned();
                }
            }
            let ranFallbackDetach = false;
            if (
                !superseded &&
                !delegatedDetachToPrototype() &&
                calledDetach !== fallbackDetach &&
                typeof fallbackDetach === "function"
            ) {
                ranFallbackDetach = true;
                try {
                    fallbackDetach.call(this);
                } catch {
                    // Best effort; still stop the newly picked stream below.
                }
                isDataGenerationChanged();
            }
            stopStreamTracks(stream, "screen", () => !superseded && isOwned());
            if (superseded || !isOwned()) return false;
            if (ranFallbackDetach) {
                try {
                    if (!isSameMediaGeneration(generation, this.generation) || !isOwned()) {
                        supersededByGeneration = true;
                        return false;
                    }
                } catch {
                    // Treat unreadable generation as still current so the error surfaces.
                }
            }
            throw error;
        }
        if (!isOwned()) {
            stopStreamTracks(stream, "screen", () => false);
            return false;
        }
        let generationAfterDetach;
        try {
            generationAfterDetach = this.generation;
        } catch (error) {
            isDataGenerationChanged();
            stopStreamTracks(stream, "screen", isOwned);
            if (!isOwned()) return false;
            throw error;
        }
        if (!isOwned() || !isSameMediaGeneration(generation, generationAfterDetach)) {
            supersededByGeneration = true;
            stopStreamTracks(stream, "screen", () => false);
            return false;
        }
        return runFrameSourceAttach(
            this,
            stream,
            sendFrames,
            "screen",
            () =>
                (frameSourceStopCounts.get(this) || 0) === stopCount &&
                (frameSourceStartCounts.get(this) || 0) === startCount &&
                !isDataGenerationChanged()
        );
    }

    stopCapture() {
        const stopCount = (frameSourceStopCounts.get(this) || 0) + 1;
        frameSourceStopCounts.set(this, stopCount);
        const startCount = frameSourceStartCounts.get(this) || 0;
        const attachCount = frameSourceAttachCounts.get(this) || 0;
        const detachCount = frameSourceDetachCounts.get(this) || 0;
        const realDetachCount = readFrameSourceRealDetachCount(this);
        let isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isStopCurrent = () =>
            (frameSourceStopCounts.get(this) || 0) === stopCount &&
            (frameSourceStartCounts.get(this) || 0) === startCount &&
            (frameSourceAttachCounts.get(this) || 0) === attachCount &&
            (frameSourceDetachCounts.get(this) || 0) === detachCount &&
            !isGenerationSuperseded();
        const canRunStopDetach = () =>
            (frameSourceStopCounts.get(this) || 0) === stopCount &&
            (frameSourceStartCounts.get(this) || 0) === startCount &&
            (frameSourceAttachCounts.get(this) || 0) === attachCount &&
            readFrameSourceRealDetachCount(this) === realDetachCount &&
            !isGenerationSuperseded();
        bumpMediaGeneration(this, "generation", isStopCurrent);
        isDataGenerationChanged = createOwnDataChangeChecker(this, "generation");
        if (isStopCurrent()) {
            runFrameSourceDetach(this, null, canRunStopDetach);
        }
    }
}

// Seconds of already-played avatar video kept in the MSE buffer. Older data is
// removed so a long session doesn't fill the buffer quota (~1 MB/s of video).
const VIDEO_BACK_BUFFER_S = 10;
// When playback starts this far behind the newest video, skip to the newest.
const VIDEO_MAX_LAG_S = 2;
const VIDEO_UNSUPPORTED_MESSAGE =
    "This browser can't play the avatar video over the WebSocket transport. " +
    "Audio and transcripts still work; try the WebRTC transport or another browser.";
const VIDEO_STOPPED_MESSAGE =
    "The avatar video stopped after a playback error. Audio and transcripts still work; " +
    "reconnect to restart the video.";
// "Save avatar video" keeps the video in memory until Disconnect, about 1 MB
// per second even while the avatar is idle, so it stops at this size (about
// 8-10 minutes) rather than let a long session run the tab out of memory.
const MAX_RECORDED_VIDEO_BYTES = 512 * 1024 * 1024;
// Cap pending MP4 chunks waiting for sourceopen or a busy SourceBuffer (~16 s
// at ~1 MB/s) so a stalled player can't grow tab memory without bound.
const MAX_QUEUED_VIDEO_BYTES = 16 * 1024 * 1024;

/**
 * Extracts a non-empty human-readable description from a caught error or
 * rejection value without throwing on null, symbols, or null-prototype objects.
 * @param {*} error
 * @returns {string}
 */
function formatMediaError(error) {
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
 * Safely formats a MIME/state label for diagnostics without invoking hostile
 * `toString()` / `valueOf()` coercions or throwing on `Symbol` /
 * `Object.create(null)`.
 * @param {unknown} value
 * @param {string} [fallback="unknown"]
 * @returns {string}
 */
function formatMediaLabel(value, fallback = "unknown") {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) return trimmed;
    }
    return fallback;
}

/**
 * Safely reads `error.name` as a string, returning `""` on null, primitives, or throwing getters.
 * @param {unknown} error
 * @returns {string}
 */
function mediaErrorName(error) {
    if (!error || typeof error !== "object") return "";
    try {
        const name = /** @type {{ name?: unknown }} */ (error).name;
        return typeof name === "string" ? name : "";
    } catch {
        return "";
    }
}

/**
 * Normalizes an in-memory byte cap. Non-numbers, non-finite values (NaN,
 * Infinity), and non-positive values (<= 0) fall back to `fallback` so memory
 * caps cannot be bypassed or report negative sizes.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function parseByteLimit(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Reads and invokes an optional manager callback property on `receiver`,
 * logging and suppressing throwing getters, synchronous throws, or rejected
 * promises so media playback continues cleanly if a handler fails. Aborts
 * before invoking the callback if `shouldRun()` becomes false before or while
 * reading `receiver[propertyName]`.
 * @param {object} receiver
 * @param {string} propertyName
 * @param {() => boolean} shouldRun
 * @param {...*} args
 */
function invokeMediaCallbackIf(receiver, propertyName, shouldRun, ...args) {
    let superseded = false;
    const isCurrent = () => {
        if (superseded) return false;
        try {
            if (!shouldRun()) {
                superseded = true;
                return false;
            }
            return true;
        } catch {
            superseded = true;
            return false;
        }
    };
    if (!isCurrent()) return;
    let handled = false;
    /** @param {unknown} error */
    const logOnce = (error) => {
        if (handled) return;
        handled = true;
        errorMediaQuietly(`Error in ${formatMediaLabel(propertyName)} callback:`, error);
    };
    let invoked = false;
    let result;
    try {
        const callback = /** @type {Record<string, unknown>} */ (receiver)[propertyName];
        if (!isCurrent() || typeof callback !== "function") return;
        invoked = true;
        result = callback.apply(receiver, args);
    } catch (error) {
        if (!invoked && !isCurrent()) return;
        logOnce(error);
        return;
    }
    if (result && (typeof result === "object" || typeof result === "function")) {
        if (!isCurrent()) {
            suppressNativePromiseRejection(result);
            return;
        }
        try {
            const then = /** @type {{then?: unknown}} */ (result).then;
            if (!isCurrent()) {
                suppressNativePromiseRejection(result);
                return;
            }
            /** @param {unknown} error */
            const handleRejection = (error) => {
                if (!isCurrent()) return;
                logOnce(error);
            };
            const isNativeThen =
                typeof then === "function" &&
                (then === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(result, then));
            if (isNativeThen) {
                /** @type {unknown} */
                let attachError;
                let hasAttachError = false;
                if (
                    !attachMediaNativePromiseHandlers(result, () => {}, handleRejection, {
                        shouldRetry: isCurrent,
                        onAfterAttach: isCurrent,
                        onError: (error) => {
                            hasAttachError = true;
                            attachError = error;
                        },
                    })
                ) {
                    const stillCurrent = isCurrent();
                    suppressNativePromiseRejection(result, isCurrent);
                    if (!stillCurrent || !isCurrent()) return;
                    logOnce(hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers"));
                }
            } else if (typeof then === "function") {
                const chained = then.call(result, () => {}, handleRejection);
                isCurrent();
                suppressNativePromiseRejection(result, isCurrent);
                if (chained !== result) {
                    suppressNativePromiseRejection(chained, isCurrent);
                }
            } else if (
                !attachMediaNativePromiseHandlers(result, () => {}, handleRejection, {
                    shouldRetry: isCurrent,
                    onAfterAttach: isCurrent,
                })
            ) {
                // Non-Promise value or hostile constructor: fall back to no-op suppression.
                isCurrent();
                suppressNativePromiseRejection(result, isCurrent);
            }
        } catch (error) {
            const stillCurrent = isCurrent();
            suppressNativePromiseRejection(result, isCurrent);
            if (!stillCurrent || !isCurrent()) return;
            logOnce(error);
        }
    }
}

/**
 * Starts playback on a media element, routing synchronous throws and rejected
 * promises/thenables through `onError` at most once and ignoring missing
 * `.play()` methods or non-Promise return values. When `isStillOwned` is
 * provided, skips invoking `.play()`, reading `.then`, or calling `onError`
 * once superseded while suppressing any native Promise rejection.
 * @param {HTMLVideoElement | null | undefined} video
 * @param {(error: unknown) => void} onError
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function playVideoElement(video, onError, isStillOwned = null) {
    if (!video) return;
    let superseded = false;
    const shouldRun = () => {
        if (superseded) return false;
        if (typeof isStillOwned !== "function") return true;
        try {
            if (!isStillOwned()) {
                superseded = true;
                return false;
            }
            return true;
        } catch {
            superseded = true;
            return false;
        }
    };
    if (!shouldRun()) return;
    let handled = false;
    /** @param {unknown} error */
    const handleOnce = (error) => {
        if (handled || !shouldRun()) return;
        handled = true;
        if (typeof onError !== "function") return;
        try {
            suppressNativePromiseRejection(onError(error));
        } catch {
            // Best effort; ignore throwing onError handlers.
        }
    };
    let result;
    try {
        const play = video.play;
        if (!shouldRun() || typeof play !== "function") return;
        result = /** @type {unknown} */ (play.call(video));
    } catch (error) {
        handleOnce(error);
        return;
    }
    if (result && (typeof result === "object" || typeof result === "function")) {
        if (!shouldRun()) {
            suppressNativePromiseRejection(result);
            return;
        }
        try {
            const then = /** @type {{then?: unknown}} */ (result).then;
            if (!shouldRun()) {
                suppressNativePromiseRejection(result);
                return;
            }
            const isNativeThen =
                typeof then === "function" &&
                (then === Promise.prototype.then || isCrossRealmNativeMediaPromiseThen(result, then));
            if (isNativeThen) {
                /** @type {unknown} */
                let attachError;
                let hasAttachError = false;
                if (
                    !attachMediaNativePromiseHandlers(result, () => {}, handleOnce, {
                        shouldRetry: shouldRun,
                        onAfterAttach: shouldRun,
                        onError: (error) => {
                            hasAttachError = true;
                            attachError = error;
                        },
                    })
                ) {
                    const stillOwned = shouldRun();
                    suppressNativePromiseRejection(result, shouldRun);
                    if (!stillOwned || !shouldRun()) return;
                    handleOnce(hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers"));
                }
            } else if (typeof then === "function") {
                const chained = then.call(result, () => {}, handleOnce);
                shouldRun();
                suppressNativePromiseRejection(result, shouldRun);
                if (chained !== result) {
                    suppressNativePromiseRejection(chained, shouldRun);
                }
            } else if (
                !attachMediaNativePromiseHandlers(result, () => {}, handleOnce, {
                    shouldRetry: shouldRun,
                    onAfterAttach: shouldRun,
                })
            ) {
                // Non-Promise value or hostile constructor: fall back to no-op suppression.
                shouldRun();
                suppressNativePromiseRejection(result, shouldRun);
            }
        } catch (error) {
            const stillOwned = shouldRun();
            suppressNativePromiseRejection(result, shouldRun);
            if (!stillOwned || !shouldRun()) return;
            handleOnce(error);
        }
    }
}

/**
 * Looks up a DOM element by id when running in a browser document.
 * @param {string} id
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {HTMLElement | null}
 */
function getDocumentElementById(id, isStillOwned = null) {
    try {
        const doc = globalThis.document;
        if (!doc) return null;
        const getById = doc.getElementById;
        if (typeof getById !== "function") return null;
        return getById.call(doc, id) ?? null;
    } catch (e) {
        if (isOwnedForLog(isStillOwned)) {
            warnMediaQuietly(`Error looking up #${formatMediaLabel(id)}:`, e);
        }
        return null;
    }
}

/**
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {HTMLVideoElement | null} The avatar's <video>, shared by both transports.
 */
function getAvatarVideoElement(isStillOwned = null) {
    return /** @type {HTMLVideoElement | null} */ (getDocumentElementById("video_player", isStillOwned));
}

/**
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {HTMLImageElement | null} Shows avatar JPEG frames (WebSocket mode).
 */
function getAvatarFrameElement(isStillOwned = null) {
    return /** @type {HTMLImageElement | null} */ (getDocumentElementById("avatar_frame_img", isStillOwned));
}

/**
 * Revokes an object URL when `URL.revokeObjectURL` is available, suppressing
 * errors so player reset and re-initialization always complete.
 * @param {string | null | undefined} url
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function revokeObjectUrl(url, isStillOwned = null) {
    if (!url) return;
    try {
        const urlApi = globalThis.URL;
        if (!urlApi) return;
        const revoke = urlApi.revokeObjectURL;
        if (typeof revoke !== "function") return;
        revoke.call(urlApi, url);
    } catch (e) {
        if (isOwnedForLog(isStillOwned)) {
            warnMediaQuietly("Error revoking object URL:", e);
        }
    }
}

/**
 * Stops playback and removes the `src` attribute when `video` still points at
 * `objectUrl`, suppressing DOM errors so player reset and setup rollback finish.
 * When `shouldClear` is provided, checks ownership before reading `src` and
 * before each DOM mutation (`pause`, `removeAttribute`, `load`) so a re-entrant
 * replacement inside a DOM getter/method is not stripped.
 * @param {HTMLVideoElement | null} video
 * @param {string | null | undefined} objectUrl
 * @param {boolean} clearOnReadError
 * @param {string} logPrefix
 * @param {(() => boolean) | null} [shouldClear]
 */
function clearMatchingVideoSrc(video, objectUrl, clearOnReadError, logPrefix, shouldClear = null) {
    if (!video || !objectUrl) return;
    if (shouldClear && !shouldClear()) return;
    let hasMatchingSrc = clearOnReadError;
    try {
        const getAttribute = video.getAttribute;
        if (shouldClear && !shouldClear()) return;
        hasMatchingSrc =
            typeof getAttribute === "function"
                ? getAttribute.call(video, "src") === objectUrl
                : video.src === objectUrl;
    } catch (e) {
        if (shouldClear && !shouldClear()) return;
        warnMediaQuietly(`${formatMediaLabel(logPrefix)} video src check warning:`, e);
    }
    if (!hasMatchingSrc || (shouldClear && !shouldClear())) return;
    try {
        const pause = video.pause;
        if (shouldClear && !shouldClear()) return;
        if (typeof pause === "function") pause.call(video);
    } catch (e) {
        if (shouldClear && !shouldClear()) return;
        warnMediaQuietly(`${formatMediaLabel(logPrefix)} video pause warning:`, e);
    }
    if (shouldClear && !shouldClear()) return;
    try {
        // Not `src = ""`, which makes Firefox try to load the page as media.
        const removeAttribute = video.removeAttribute;
        if (shouldClear && !shouldClear()) return;
        if (typeof removeAttribute === "function") removeAttribute.call(video, "src");
    } catch (e) {
        if (shouldClear && !shouldClear()) return;
        warnMediaQuietly(`${formatMediaLabel(logPrefix)} video removeAttribute warning:`, e);
    }
    if (shouldClear && !shouldClear()) return;
    try {
        const load = video.load;
        if (shouldClear && !shouldClear()) return;
        if (typeof load === "function") load.call(video);
    } catch (e) {
        if (shouldClear && !shouldClear()) return;
        warnMediaQuietly(`${formatMediaLabel(logPrefix)} video load warning:`, e);
    }
}

/**
 * Resolves the available MediaSource constructor (`ManagedMediaSource` first
 * for Safari/iOS, then `MediaSource`) from `window` or `globalThis`.
 * @returns {typeof MediaSource | null}
 */
function getMediaSourceClass() {
    /** @type {(Window & typeof globalThis) | null} */
    let win = null;
    try {
        const candidate = globalThis.window;
        if (candidate) win = candidate;
    } catch {
        // Fall through to globalThis-only lookup.
    }
    const g = /** @type {{ ManagedMediaSource?: typeof MediaSource, MediaSource?: typeof MediaSource }} */ (
        /** @type {unknown} */ (globalThis)
    );
    /** @type {Array<{ host: { ManagedMediaSource?: typeof MediaSource, MediaSource?: typeof MediaSource }, key: "ManagedMediaSource" | "MediaSource" }>} */
    const lookups =
        win && win !== /** @type {unknown} */ (g)
            ? [
                  { host: win, key: "ManagedMediaSource" },
                  { host: win, key: "MediaSource" },
                  { host: g, key: "ManagedMediaSource" },
                  { host: g, key: "MediaSource" },
              ]
            : [
                  { host: g, key: "ManagedMediaSource" },
                  { host: g, key: "MediaSource" },
              ];
    for (const { host, key } of lookups) {
        try {
            const candidate = host[key];
            if (typeof candidate === "function") return candidate;
        } catch {
            // Try next constructor source.
        }
    }
    return null;
}

/**
 * Counts resetPlayer() runs per LiveVideoOutputManager so initMediaSource(),
 * its callbacks, and queue/buffer helpers detect re-entrant resets across
 * synchronous DOM/MSE/URL callbacks even on frozen instances.
 * @type {WeakMap<object, number>}
 */
const videoOutputResetCounts = new WeakMap();

/**
 * Counts initMediaSource() entries per LiveVideoOutputManager so a nested
 * initMediaSource() supersedes an outer call cleanly.
 * @type {WeakMap<object, number>}
 */
const videoOutputInitCounts = new WeakMap();

/**
 * Counts failPlayback() entries per LiveVideoOutputManager so re-entrant
 * failure inside queue, buffer, or recording callbacks stops stale work cleanly
 * even on frozen instances.
 * @type {WeakMap<object, number>}
 */
const videoOutputFailCounts = new WeakMap();

/**
 * Counts synthetic failPlayback counter bumps made by runVideoOutputMethod()
 * for non-delegating overrides so prototype delegation checks only treat real
 * LiveVideoOutputManager.prototype.failPlayback runs as delegated.
 * @type {WeakMap<object, number>}
 */
const videoOutputSyntheticFailCounts = new WeakMap();

/**
 * Returns the count of non-synthetic failPlayback bumps on a
 * LiveVideoOutputManager so `runVideoOutputMethod(manager, "failPlayback", ...)`
 * predicates still fall back to `LiveVideoOutputManager.prototype.failPlayback`
 * after an inner synthetic failPlayback bump while skipping fallback when a
 * real failPlayback ran.
 * @param {object} manager
 * @returns {number}
 */
function readVideoOutputRealFailCount(manager) {
    return (videoOutputFailCounts.get(manager) || 0) - (videoOutputSyntheticFailCounts.get(manager) || 0);
}

/**
 * Counts clearRecordedChunks() runs per LiveVideoOutputManager so recordChunk()
 * and _finishRecording() stop stale recording mutations across synchronous
 * callbacks even on frozen instances.
 * @type {WeakMap<object, number>}
 */
const videoOutputRecordClearCounts = new WeakMap();

/**
 * Counts synthetic clearRecordedChunks counter bumps made by
 * runVideoOutputMethod() for non-delegating overrides so prototype delegation
 * checks only treat real LiveVideoOutputManager.prototype.clearRecordedChunks
 * runs as delegated.
 * @type {WeakMap<object, number>}
 */
const videoOutputSyntheticRecordClearCounts = new WeakMap();

/**
 * Counts recordChunk() entries per LiveVideoOutputManager so re-entrant
 * recording calls supersede an outer call cleanly even on frozen instances.
 * @type {WeakMap<object, number>}
 */
const videoOutputRecordChunkCounts = new WeakMap();

/**
 * Counts _finishRecording() entries per LiveVideoOutputManager so re-entrant
 * finalization calls do not duplicate finalized Blobs or clobber newer chunks.
 * @type {WeakMap<object, number>}
 */
const videoOutputFinishRecordingCounts = new WeakMap();

/**
 * Counts superseded finishRecording() -> _finishRecording() dispatches per
 * LiveVideoOutputManager so recordChunk() notices when a _finishRecording
 * getter re-entrantly finalizes the recording and causes runVideoOutputMethod()
 * to bail.
 * @type {WeakMap<object, number>}
 */
const videoOutputFinishSupersededCounts = new WeakMap();

/**
 * Counts JPEG/image avatar frame renders per LiveVideoOutputManager so
 * resetPlayer() and hideAvatarFrame() do not wipe a newer frame started
 * re-entrantly during teardown.
 * @type {WeakMap<object, number>}
 */
const videoOutputFrameCounts = new WeakMap();

/**
 * Counts hideAvatarFrame() runs per LiveVideoOutputManager so
 * runVideoOutputMethod() does not invoke prototype.hideAvatarFrame a second
 * time when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const videoOutputHideFrameCounts = new WeakMap();

/**
 * Counts markUnplayable() runs per LiveVideoOutputManager so
 * runVideoOutputMethod() does not invoke prototype.markUnplayable a second time
 * when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const videoOutputMarkUnplayableCounts = new WeakMap();

/**
 * Counts queuedBytes mutations per LiveVideoOutputManager so appendNextChunk()
 * QuotaExceededError recovery notices re-entrant playVideoChunk() updates even
 * when queuedBytes is an accessor property while preserving single-read checks.
 * @type {WeakMap<object, number>}
 */
const videoOutputQueuedBytesVersions = new WeakMap();

/**
 * Records a queuedBytes write for a LiveVideoOutputManager instance.
 * @param {object} manager
 * @returns {number}
 */
function bumpVideoOutputQueuedBytesVersion(manager) {
    const next = (videoOutputQueuedBytesVersions.get(manager) || 0) + 1;
    videoOutputQueuedBytesVersions.set(manager, next);
    return next;
}

/**
 * Reads `manager.queuedBytes` without triggering an extra getter call when
 * no re-entrant `queuedBytes` mutation happened since `expectedVersion`.
 * @param {LiveVideoOutputManager} manager
 * @param {number} fallback
 * @param {number} expectedVersion
 * @returns {number}
 */
function readCurrentVideoQueuedBytes(manager, fallback, expectedVersion) {
    if (isWeakKey(manager)) {
        try {
            const desc = Object.getOwnPropertyDescriptor(manager, "queuedBytes");
            if (desc && "value" in desc) {
                return normalizeByteCount(desc.value);
            }
        } catch {
            // Fall through to versioned getter read.
        }
    }
    if ((videoOutputQueuedBytesVersions.get(manager) || 0) !== expectedVersion) {
        return normalizeByteCount(manager.queuedBytes);
    }
    return fallback;
}

/**
 * Tracks LiveVideoOutputManager instances currently running
 * attachVideoListeners() so a re-entrant call inside video.addEventListener
 * does not bind duplicate listeners before videoListenersAttached is set.
 * @type {WeakSet<object>}
 */
const attachingVideoListeners = new WeakSet();

/**
 * Snapshots reset, init, and fail counts for a LiveVideoOutputManager and
 * returns a predicate that becomes true as soon as any lifecycle transition
 * runs (without reading any instance properties).
 * @param {LiveVideoOutputManager} manager
 * @returns {() => boolean}
 */
function trackVideoOutputLifecycle(manager) {
    const resetBefore = videoOutputResetCounts.get(manager) || 0;
    const initBefore = videoOutputInitCounts.get(manager) || 0;
    const failBefore = videoOutputFailCounts.get(manager) || 0;
    return () =>
        (videoOutputResetCounts.get(manager) || 0) !== resetBefore ||
        (videoOutputInitCounts.get(manager) || 0) !== initBefore ||
        (videoOutputFailCounts.get(manager) || 0) !== failBefore;
}

/**
 * Snapshots reset and clear counts for a LiveVideoOutputManager so
 * _finishRecording() and getRecordings() detect re-entrant clears or resets
 * without reading instance properties.
 * @param {LiveVideoOutputManager} manager
 * @returns {() => boolean}
 */
function trackVideoOutputRecordingClear(manager) {
    const resetBefore = videoOutputResetCounts.get(manager) || 0;
    const clearBefore = videoOutputRecordClearCounts.get(manager) || 0;
    return () =>
        (videoOutputResetCounts.get(manager) || 0) !== resetBefore ||
        (videoOutputRecordClearCounts.get(manager) || 0) !== clearBefore;
}

/**
 * Tracks active initMediaSource() invocations so rollback knows whether
 * resetPlayer() or a nested initMediaSource() already revoked objectUrl.
 * @type {Array<{ manager: LiveVideoOutputManager, objectUrl: string, revoked: boolean }>}
 */
const activeVideoOutputInits = [];

/**
 * @param {LiveVideoOutputManager} manager
 * @param {string | null | undefined} url
 */
function markRevokedVideoObjectUrl(manager, url) {
    if (!url) return;
    for (let i = activeVideoOutputInits.length - 1; i >= 0; i--) {
        if (activeVideoOutputInits[i].manager === manager && activeVideoOutputInits[i].objectUrl === url) {
            activeVideoOutputInits[i].revoked = true;
        }
    }
}

/**
 * @param {{ manager: LiveVideoOutputManager, objectUrl: string, revoked: boolean }} record
 */
function removeActiveVideoInit(record) {
    const idx = activeVideoOutputInits.lastIndexOf(record);
    if (idx !== -1) {
        activeVideoOutputInits.splice(idx, 1);
    }
}

/**
 * Runs a LiveVideoOutputManager failure or teardown helper in isolation,
 * falling back to the prototype method if the property getter throws, is not a
 * function, or throws during execution (without double-running when the
 * prototype itself ran). Aborts before invoking the method, bumping fallback
 * counters, or running the prototype fallback if a re-entrant lifecycle call
 * changes ownership (or `options.shouldRun()` returns false), and notifies
 * `options.onSuperseded` when aborted due to supersession (including when a
 * property getter re-entrantly invokes the prototype method before returning).
 * @param {LiveVideoOutputManager} manager
 * @param {"failPlayback" | "markUnplayable" | "finishRecording" | "_finishRecording" | "clearRecordedChunks" | "hideAvatarFrame"} methodName
 * @param {{ args?: any[], errorLabel?: string, shouldRun?: (() => boolean) | null, onSuperseded?: (() => void) | null }} [options]
 * @returns {any}
 */
function runVideoOutputMethod(manager, methodName, options = {}) {
    const { args = [], errorLabel, shouldRun = null, onSuperseded = null } = options;
    const notifySuperseded = () => {
        if (typeof onSuperseded === "function") onSuperseded();
    };
    if (shouldRun && !shouldRun()) {
        notifySuperseded();
        return undefined;
    }
    const fallback = /** @type {(...a: any[]) => any} */ (LiveVideoOutputManager.prototype[methodName]);
    const beforeResetCount = videoOutputResetCounts.get(manager) || 0;
    const beforeInitCount = videoOutputInitCounts.get(manager) || 0;
    const beforeFailCount = videoOutputFailCounts.get(manager) || 0;
    const beforeSyntheticFailCount = videoOutputSyntheticFailCounts.get(manager) || 0;
    const beforeClearCount = videoOutputRecordClearCounts.get(manager) || 0;
    const beforeSyntheticClearCount = videoOutputSyntheticRecordClearCounts.get(manager) || 0;
    const beforeFinishCount = videoOutputFinishRecordingCounts.get(manager) || 0;
    const beforeFrameCount = videoOutputFrameCounts.get(manager) || 0;
    const beforeHideFrameCount = videoOutputHideFrameCounts.get(manager) || 0;
    const beforeMarkUnplayableCount = videoOutputMarkUnplayableCounts.get(manager) || 0;
    const resetOrInitChanged = () =>
        (videoOutputResetCounts.get(manager) || 0) !== beforeResetCount ||
        (videoOutputInitCounts.get(manager) || 0) !== beforeInitCount;
    const otherLifecycleChanged = () =>
        resetOrInitChanged() ||
        (methodName === "markUnplayable" && (videoOutputFailCounts.get(manager) || 0) !== beforeFailCount) ||
        ((methodName === "finishRecording" || methodName === "_finishRecording") &&
            (videoOutputRecordClearCounts.get(manager) || 0) !== beforeClearCount) ||
        (methodName === "hideAvatarFrame" && (videoOutputFrameCounts.get(manager) || 0) !== beforeFrameCount);
    const delegatedToPrototype = () =>
        (methodName === "failPlayback" &&
            (videoOutputFailCounts.get(manager) || 0) - beforeFailCount >
                (videoOutputSyntheticFailCounts.get(manager) || 0) - beforeSyntheticFailCount) ||
        (methodName === "markUnplayable" &&
            (videoOutputMarkUnplayableCounts.get(manager) || 0) !== beforeMarkUnplayableCount) ||
        ((methodName === "finishRecording" || methodName === "_finishRecording") &&
            (videoOutputFinishRecordingCounts.get(manager) || 0) !== beforeFinishCount) ||
        (methodName === "clearRecordedChunks" &&
            (videoOutputRecordClearCounts.get(manager) || 0) - beforeClearCount >
                (videoOutputSyntheticRecordClearCounts.get(manager) || 0) - beforeSyntheticClearCount) ||
        (methodName === "hideAvatarFrame" &&
            (videoOutputHideFrameCounts.get(manager) || 0) !== beforeHideFrameCount);
    const hasLifecycleChanged = () =>
        otherLifecycleChanged() ||
        delegatedToPrototype() ||
        (methodName === "failPlayback" && (videoOutputFailCounts.get(manager) || 0) !== beforeFailCount) ||
        (methodName === "clearRecordedChunks" &&
            (videoOutputRecordClearCounts.get(manager) || 0) !== beforeClearCount);
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (manager[methodName]);
        if (hasLifecycleChanged() || (shouldRun && !shouldRun())) {
            notifySuperseded();
            return undefined;
        }
        if (typeof method !== "function") {
            throw new TypeError(`${methodName} is not a function`);
        }
        called = method;
        const result = /** @type {(...a: any[]) => any} */ (method).apply(manager, args);
        if (
            otherLifecycleChanged() ||
            (!delegatedToPrototype() &&
                shouldRun &&
                ((methodName === "failPlayback" && (videoOutputFailCounts.get(manager) || 0) !== beforeFailCount) ||
                    (methodName === "clearRecordedChunks" &&
                        (videoOutputRecordClearCounts.get(manager) || 0) !== beforeClearCount) ||
                    !shouldRun()))
        ) {
            notifySuperseded();
            return undefined;
        }
        if (shouldRun && !shouldRun()) {
            return undefined;
        }
        if (
            methodName === "failPlayback" &&
            !delegatedToPrototype() &&
            (videoOutputFailCounts.get(manager) || 0) === beforeFailCount
        ) {
            videoOutputFailCounts.set(manager, beforeFailCount + 1);
            videoOutputSyntheticFailCounts.set(
                manager,
                (videoOutputSyntheticFailCounts.get(manager) || 0) + 1
            );
        }
        if (
            methodName === "clearRecordedChunks" &&
            !delegatedToPrototype() &&
            (videoOutputRecordClearCounts.get(manager) || 0) === beforeClearCount
        ) {
            videoOutputRecordClearCounts.set(manager, beforeClearCount + 1);
            videoOutputSyntheticRecordClearCounts.set(
                manager,
                (videoOutputSyntheticRecordClearCounts.get(manager) || 0) + 1
            );
        }
        return result;
    } catch (error) {
        if (otherLifecycleChanged() || delegatedToPrototype() || (shouldRun && !shouldRun())) {
            if (called === null || otherLifecycleChanged() || !delegatedToPrototype()) {
                notifySuperseded();
            }
            return undefined;
        }
        if (errorLabel) {
            errorMediaQuietly(errorLabel, error);
            if (otherLifecycleChanged() || delegatedToPrototype() || (shouldRun && !shouldRun())) {
                notifySuperseded();
                return undefined;
            }
        }
        if (called !== fallback && typeof fallback === "function") {
            try {
                const fallbackResult = fallback.apply(manager, args);
                if (otherLifecycleChanged() || (!delegatedToPrototype() && shouldRun && !shouldRun())) {
                    notifySuperseded();
                    return undefined;
                }
                if (shouldRun && !shouldRun()) {
                    return undefined;
                }
                return fallbackResult;
            } catch (fallbackError) {
                if (otherLifecycleChanged() || (!delegatedToPrototype() && shouldRun && !shouldRun())) {
                    notifySuperseded();
                } else if (errorLabel && (!shouldRun || shouldRun())) {
                    errorMediaQuietly(errorLabel, fallbackError);
                }
            }
        }
        return undefined;
    }
}

/** Plays the avatar's fragmented-MP4 stream (WebSocket mode) through MSE. */
class LiveVideoOutputManager {
    constructor() {
        this.mediaSource = null;
        this.sourceBuffer = null;
        this.objectUrl = null;
        /** @type {ArrayBuffer[]} */
        this.chunkQueue = [];
        this.queuedBytes = 0;
        this.maxQueuedBytes = MAX_QUEUED_VIDEO_BYTES;
        this.initialized = false;
        this.codec = 'video/mp4; codecs="avc1.42c020, mp4a.40.2"';
        // Received video is kept for download only when this is set, since it
        // grows by about 1 MB per second.
        this.recordingEnabled = false;
        this.recordedChunks = [];
        this.finishedRecordings = [];
        // Bytes in recordedChunks and finishedRecordings, which both stay in
        // memory until clearRecordedChunks().
        this.recordedBytes = 0;
        this.maxRecordedBytes = MAX_RECORDED_VIDEO_BYTES;
        // Set once recordedBytes would pass maxRecordedBytes; later chunks
        // aren't recorded until clearRecordedChunks().
        this.recordingLimitReached = false;
        // Called once when recording stops at maxRecordedBytes, with a message
        // for the user.
        /** @type {(message: string) => void} */
        this.onRecordingLimit = () => {};
        this.videoListenersAttached = false;
        // Called when the browser refuses to start playback without a click.
        this.onAutoplayBlocked = () => {};
        // Set once the current stream can't be played; its chunks are then
        // dropped instead of queued (they arrive at about 1 MB per second).
        this.playbackFailed = false;
        // Why MSE can't play this stream, when it can't. The user is told at the
        // first MP4 chunk: audio-only and JPEG-frame streams never need MSE.
        /** @type {?string} */
        this.unplayableDetail = null;
        // Called once per stream with a message for the user when it can't be
        // played. Audio and transcripts keep working.
        /** @type {(message: string) => void} */
        this.onPlaybackError = () => {};
    }

    /** Hides and clears the JPEG avatar frame image, if one was created. */
    hideAvatarFrame() {
        const hideGen = (videoOutputHideFrameCounts.get(this) || 0) + 1;
        videoOutputHideFrameCounts.set(this, hideGen);
        const frameBefore = videoOutputFrameCounts.get(this) || 0;
        const resetBefore = videoOutputResetCounts.get(this) || 0;
        const initBefore = videoOutputInitCounts.get(this) || 0;
        const isHideSuperseded = () =>
            (videoOutputFrameCounts.get(this) || 0) !== frameBefore ||
            (videoOutputHideFrameCounts.get(this) || 0) !== hideGen ||
            (videoOutputResetCounts.get(this) || 0) !== resetBefore ||
            (videoOutputInitCounts.get(this) || 0) !== initBefore;
        const imgEl = getAvatarFrameElement(() => !isHideSuperseded());
        if (!imgEl || isHideSuperseded()) return;
        try {
            const style = imgEl.style;
            if (style && !isHideSuperseded()) style.display = "none";
        } catch (e) {
            if (!isHideSuperseded()) {
                warnMediaQuietly("hideAvatarFrame style warning:", e);
            }
        }
        if (isHideSuperseded()) return;
        try {
            // Not `src = ""`, which resolves to the page URL and fires an image error event.
            const removeAttribute = imgEl.removeAttribute;
            if (typeof removeAttribute === "function" && !isHideSuperseded()) {
                removeAttribute.call(imgEl, "src");
            }
        } catch (e) {
            if (!isHideSuperseded()) {
                warnMediaQuietly("hideAvatarFrame removeAttribute warning:", e);
            }
        }
    }

    /** Starts a new stream. Each connection sends its own MP4 init segment. */
    initMediaSource() {
        const initGen = (videoOutputInitCounts.get(this) || 0) + 1;
        videoOutputInitCounts.set(this, initGen);
        const resetBefore = videoOutputResetCounts.get(this) || 0;
        const isReplaced = () => (videoOutputInitCounts.get(this) || 0) !== initGen;
        const isSuperseded = () =>
            (videoOutputResetCounts.get(this) || 0) !== resetBefore || isReplaced();

        // Chunks of the previous stream can't be appended to the new one, and
        // can't share a file with it either.
        runVideoOutputMethod(this, "finishRecording", {
            errorLabel: "Error finishing avatar video recording:",
        });
        if (isSuperseded()) return;
        const teardownWrites = [
            () => {
                this.chunkQueue = [];
            },
            () => {
                bumpVideoOutputQueuedBytesVersion(this);
                this.queuedBytes = 0;
            },
            () => {
                this.mediaSource = null;
            },
            () => {
                this.sourceBuffer = null;
            },
            () => {
                this.initialized = false;
            },
            () => {
                this.playbackFailed = false;
            },
            () => {
                this.unplayableDetail = null;
            },
        ];
        for (const write of teardownWrites) {
            if (isSuperseded()) return;
            writeTeardownField(write);
        }
        if (isSuperseded()) return;
        const previousObjectUrl = readTeardownField(() => this.objectUrl);
        if (isSuperseded()) return;
        writeTeardownField(() => {
            this.objectUrl = null;
        });
        if (!isSuperseded()) {
            runVideoOutputMethod(this, "hideAvatarFrame");
        }

        const video = !isSuperseded() ? getAvatarVideoElement(() => !isSuperseded()) : null;
        clearMatchingVideoSrc(video, previousObjectUrl, false, "initMediaSource", () => !isSuperseded());
        markRevokedVideoObjectUrl(this, previousObjectUrl);
        revokeObjectUrl(previousObjectUrl, () => !isSuperseded());
        if (isSuperseded()) return;
        if (!video) {
            runVideoOutputMethod(this, "failPlayback", {
                args: ["video_player element not found for LiveVideoOutputManager", null],
            });
            return;
        }
        const failBefore = videoOutputFailCounts.get(this) || 0;
        const markUnplayableBefore = videoOutputMarkUnplayableCounts.get(this) || 0;
        const frameBefore = videoOutputFrameCounts.get(this) || 0;
        const isStreamSuperseded = () =>
            isSuperseded() ||
            (videoOutputFailCounts.get(this) || 0) !== failBefore ||
            (videoOutputMarkUnplayableCounts.get(this) || 0) !== markUnplayableBefore;

        const MediaSourceClass = getMediaSourceClass();
        if (isStreamSuperseded()) return;
        const codec = this.codec;
        if (isStreamSuperseded()) return;
        let codecSupported = false;
        if (MediaSourceClass) {
            try {
                const isTypeSupported = MediaSourceClass.isTypeSupported;
                if (isStreamSuperseded()) return;
                if (typeof isTypeSupported === "function") {
                    codecSupported = Boolean(isTypeSupported.call(MediaSourceClass, codec));
                }
            } catch (e) {
                if (isStreamSuperseded()) return;
                warnMediaQuietly("MediaSource.isTypeSupported warning:", e);
            }
        }
        if (isStreamSuperseded()) return;
        if (!MediaSourceClass || !codecSupported) {
            runVideoOutputMethod(this, "markUnplayable", {
                args: [`Media Source Extensions can't play ${formatMediaLabel(codec)}`],
                shouldRun: () => !isStreamSuperseded(),
            });
            return;
        }

        const mediaSource = new MediaSourceClass();
        if (isStreamSuperseded()) return;
        const urlApi = URL;
        if (isStreamSuperseded()) return;
        const createObjectUrl = urlApi.createObjectURL;
        if (isStreamSuperseded()) return;
        const objectUrl = createObjectUrl.call(urlApi, mediaSource);
        const initRecord = { manager: this, objectUrl, revoked: false };
        activeVideoOutputInits.push(initRecord);
        let mediaSourceAttempted = false;
        let objectUrlAttempted = false;
        let videoSrcAttempted = false;
        let videoSrcAssigned = false;
        const rollbackInit = () => {
            if (mediaSourceAttempted && !isReplaced()) {
                clearOwnedMediaField(this, "mediaSource", mediaSource, () => !isReplaced(), () => !isReplaced());
            }
            if (objectUrlAttempted && !isReplaced()) {
                clearOwnedMediaField(this, "objectUrl", objectUrl, () => !isReplaced(), () => !isReplaced());
            }
            if (videoSrcAttempted) {
                clearMatchingVideoSrc(
                    video,
                    objectUrl,
                    videoSrcAssigned && !isReplaced(),
                    "initMediaSource",
                    () => !isReplaced()
                );
            }
            if (!initRecord.revoked) {
                initRecord.revoked = true;
                revokeObjectUrl(objectUrl, () => !isStreamSuperseded());
            }
        };
        try {
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            mediaSourceAttempted = true;
            this.mediaSource = mediaSource;
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            objectUrlAttempted = true;
            this.objectUrl = objectUrl;
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            const addSourceOpenListener = mediaSource.addEventListener;
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            addSourceOpenListener.call(mediaSource, 'sourceopen', () => {
                if (isStreamSuperseded()) return;
                try {
                    if (
                        this.mediaSource !== mediaSource ||
                        this.sourceBuffer ||
                        this.playbackFailed ||
                        this.unplayableDetail
                    ) {
                        return;
                    }
                } catch (e) {
                    if (!isStreamSuperseded()) {
                        warnMediaQuietly("sourceopen state check warning:", e);
                    }
                    return;
                }
                if (isStreamSuperseded()) return;
                /** @type {SourceBuffer | null} */
                let sourceBuffer = null;
                let sourceBufferAttempted = false;
                let initializedAttempted = false;
                const rollbackSourceOpen = () => {
                    if (sourceBufferAttempted && sourceBuffer && !isReplaced()) {
                        clearOwnedMediaField(
                            this,
                            "sourceBuffer",
                            sourceBuffer,
                            () => !isReplaced(),
                            () => !isReplaced()
                        );
                    }
                    if (initializedAttempted && !isReplaced()) {
                        writeTeardownField(() => {
                            this.initialized = false;
                        });
                    }
                };
                try {
                    const addSourceBuffer = mediaSource.addSourceBuffer;
                    if (isStreamSuperseded()) return;
                    sourceBuffer = addSourceBuffer.call(mediaSource, codec);
                    if (isStreamSuperseded()) return;
                    const attachedSourceBuffer = sourceBuffer;
                    const addSourceBufferListener = attachedSourceBuffer.addEventListener;
                    if (isStreamSuperseded()) return;
                    addSourceBufferListener.call(attachedSourceBuffer, 'updateend', () => {
                        const isSourceBufferOwned = () =>
                            !isStreamSuperseded() &&
                            readTeardownField(() => this.sourceBuffer) === attachedSourceBuffer &&
                            !isStreamSuperseded();
                        if (!isSourceBufferOwned()) return;
                        try {
                            const processQueue = this.processQueue;
                            if (!isSourceBufferOwned()) return;
                            processQueue.call(this);
                        } catch (e) {
                            if (isSourceBufferOwned()) {
                                warnMediaQuietly("updateend processQueue warning:", e);
                            }
                        }
                    });
                    if (isStreamSuperseded()) return;
                    sourceBufferAttempted = true;
                    this.sourceBuffer = attachedSourceBuffer;
                    if (isStreamSuperseded()) {
                        rollbackSourceOpen();
                        return;
                    }
                    initializedAttempted = true;
                    this.initialized = true;
                    if (isStreamSuperseded()) {
                        rollbackSourceOpen();
                        return;
                    }
                    const processQueue = this.processQueue;
                    if (isStreamSuperseded()) {
                        rollbackSourceOpen();
                        return;
                    }
                    processQueue.call(this);
                } catch (e) {
                    const needsRollback = (sourceBufferAttempted && Boolean(sourceBuffer)) || initializedAttempted;
                    let sameMediaSource = needsRollback ? !isSuperseded() : !isStreamSuperseded();
                    if (sameMediaSource) {
                        try {
                            sameMediaSource =
                                this.mediaSource === mediaSource &&
                                (needsRollback ? !isSuperseded() : !isStreamSuperseded());
                        } catch {
                            // Best effort: getter threw, so treat this stream as still current unless superseded.
                            sameMediaSource = needsRollback ? !isSuperseded() : !isStreamSuperseded();
                        }
                    }
                    if (sourceBufferAttempted && sourceBuffer && !isReplaced()) {
                        clearOwnedMediaField(
                            this,
                            "sourceBuffer",
                            sourceBuffer,
                            () => sameMediaSource && !isSuperseded(),
                            () => !isReplaced()
                        );
                    }
                    if (initializedAttempted && sameMediaSource && !isSuperseded()) {
                        writeTeardownField(() => {
                            this.initialized = false;
                        });
                    }
                    if (sameMediaSource && !isStreamSuperseded()) {
                        const detail = `Error adding source buffer: ${formatMediaError(e)}`;
                        if (!isStreamSuperseded()) {
                            runVideoOutputMethod(this, "markUnplayable", {
                                args: [detail],
                                shouldRun: () => !isStreamSuperseded(),
                            });
                        }
                    }
                }
            });
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            const addErrorListener = mediaSource.addEventListener;
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            addErrorListener.call(mediaSource, 'error', e => {
                if (isStreamSuperseded()) return;
                if (readTeardownField(() => this.mediaSource) !== mediaSource) return;
                if (isStreamSuperseded()) return;
                errorMediaQuietly('MediaSource error', e);
            });
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }

            try {
                const style = video.style;
                if (
                    style &&
                    !isStreamSuperseded() &&
                    (videoOutputFrameCounts.get(this) || 0) === frameBefore
                ) {
                    style.display = "block";
                }
            } catch (e) {
                if (!isStreamSuperseded()) {
                    warnMediaQuietly("initMediaSource video style warning:", e);
                }
            }
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            videoSrcAttempted = true;
            video.src = objectUrl;
            videoSrcAssigned = true;
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            const attachVideoListeners = this.attachVideoListeners;
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
            attachVideoListeners.call(this, video);
            if (isStreamSuperseded()) {
                rollbackInit();
                return;
            }
        } catch (e) {
            rollbackInit();
            throw e;
        } finally {
            removeActiveVideoInit(initRecord);
        }
        if (isStreamSuperseded()) return;
        const isPlayOwned = () => {
            if (isStreamSuperseded()) return false;
            try {
                if (this.mediaSource !== mediaSource || this.playbackFailed) return false;
            } catch (readErr) {
                if (!isStreamSuperseded()) {
                    warnMediaQuietly("playVideoElement state check warning:", readErr);
                }
                return false;
            }
            return !isStreamSuperseded();
        };
        playVideoElement(
            video,
            (err) => {
                if (!isPlayOwned()) return;
                if (mediaErrorName(err) === "NotAllowedError" && isPlayOwned()) {
                    invokeMediaCallbackIf(this, "onAutoplayBlocked", isPlayOwned);
                }
            },
            isPlayOwned
        );
    }

    attachVideoListeners(video) {
        if (!video) return;
        if (attachingVideoListeners.has(this)) return;
        const isSuperseded = trackVideoOutputLifecycle(this);
        if (this.videoListenersAttached || isSuperseded()) return;
        /** @type {((type: string, listener: () => void) => void) | null} */
        let addEventListener = null;
        try {
            const candidate = video.addEventListener;
            if (isSuperseded()) return;
            if (typeof candidate === "function") {
                addEventListener = candidate;
            }
        } catch (e) {
            if (!isSuperseded()) {
                warnMediaQuietly("attachVideoListeners addEventListener warning:", e);
            }
            return;
        }
        if (!addEventListener || isSuperseded()) return;
        const bindListener = addEventListener;

        let attached = false;
        /**
         * @param {string} type
         * @param {() => void} listener
         */
        const addVideoListener = (type, listener) => {
            if (isSuperseded()) return;
            try {
                bindListener.call(video, type, listener);
                attached = true;
            } catch (e) {
                if (!isSuperseded()) {
                    warnMediaQuietly(`attachVideoListeners ${type} listener warning:`, e);
                }
            }
        };

        attachingVideoListeners.add(this);
        try {
            addVideoListener('waiting', () => {
                const isWaitingSuperseded = trackVideoOutputLifecycle(this);
                // Ignore WebRTC streams (attached via srcObject) and failed MSE playback
                // so #recommended-video-bitrate (WebSocket-only) is not overwritten.
                const isWaitingActive = () =>
                    !isWaitingSuperseded() &&
                    !readTeardownField(() => this.playbackFailed) &&
                    !isWaitingSuperseded() &&
                    !readTeardownField(() => video.srcObject) &&
                    !isWaitingSuperseded();
                if (!isWaitingActive()) return;
                let rawDownloadKBps = 0;
                const downloadSpeedElement = getDocumentElementById('download-speed', isWaitingActive);
                if (!isWaitingActive()) return;
                if (downloadSpeedElement) {
                    /** @type {unknown} */
                    let rawDownloadSpeed;
                    try {
                        rawDownloadSpeed = downloadSpeedElement.textContent;
                    } catch (e) {
                        if (isWaitingActive()) {
                            warnMediaQuietly("waiting download-speed read warning:", e);
                        }
                    }
                    if (!isWaitingActive()) return;
                    if (typeof rawDownloadSpeed === "number") {
                        rawDownloadKBps = rawDownloadSpeed;
                    } else if (typeof rawDownloadSpeed === "string" && rawDownloadSpeed.trim() !== "") {
                        rawDownloadKBps = Number(rawDownloadSpeed);
                    }
                }
                const downloadKBps =
                    Number.isFinite(rawDownloadKBps) && rawDownloadKBps > 0 ? rawDownloadKBps : 0;
                const rawBitrate = downloadKBps * 1024 * 8 * 0.5;
                const bitrate = Number.isFinite(rawBitrate) ? rawBitrate : 0;
                const recommendedBitrateElement = getDocumentElementById(
                    'recommended-video-bitrate',
                    isWaitingActive
                );
                if (!isWaitingActive()) return;
                if (recommendedBitrateElement) {
                    try {
                        recommendedBitrateElement.textContent = bitrate.toFixed(2);
                    } catch (e) {
                        if (isWaitingActive()) {
                            warnMediaQuietly("waiting bitrate element warning:", e);
                        }
                    }
                }
            });

            addVideoListener('playing', () => {
                const isPlayingSuperseded = trackVideoOutputLifecycle(this);
                // Ignore WebRTC streams (attached via srcObject) and failed MSE playback
                // so #recommended-video-bitrate (WebSocket-only) is not overwritten.
                const isPlayingActive = () =>
                    !isPlayingSuperseded() &&
                    !readTeardownField(() => this.playbackFailed) &&
                    !isPlayingSuperseded() &&
                    !readTeardownField(() => video.srcObject) &&
                    !isPlayingSuperseded();
                if (!isPlayingActive()) return;
                const recommendedBitrateElement = getDocumentElementById(
                    'recommended-video-bitrate',
                    isPlayingActive
                );
                if (!isPlayingActive()) return;
                if (recommendedBitrateElement) {
                    try {
                        recommendedBitrateElement.textContent = "0";
                    } catch (e) {
                        if (isPlayingActive()) {
                            warnMediaQuietly("playing bitrate element warning:", e);
                        }
                    }
                }
            });

            // After a pause (or blocked autoplay) the playhead is behind the
            // stream; jump to the live edge instead of playing stale video.
            addVideoListener('play', () => {
                const isPlaySuperseded = trackVideoOutputLifecycle(this);
                const isPlayActive = () =>
                    !isPlaySuperseded() &&
                    !this.playbackFailed &&
                    !isPlaySuperseded() &&
                    !video.srcObject &&
                    !isPlaySuperseded();
                try {
                    if (!isPlayActive()) return;
                    const sourceBuffer = this.sourceBuffer;
                    if (!sourceBuffer || !isPlayActive()) return;
                    const buffered = sourceBuffer.buffered;
                    if (!buffered || !isPlayActive()) return;
                    const bufferedLength = buffered.length;
                    if (!isPlayActive() || !Number.isInteger(bufferedLength) || bufferedLength <= 0) return;
                    const bufferedEnd = buffered.end;
                    if (!isPlayActive()) return;
                    const liveEdge = bufferedEnd.call(buffered, bufferedLength - 1);
                    if (typeof liveEdge !== "number" || !Number.isFinite(liveEdge) || !isPlayActive()) return;
                    const currentTime = video.currentTime;
                    if (
                        typeof currentTime !== "number" ||
                        !Number.isFinite(currentTime) ||
                        !isPlayActive()
                    ) {
                        return;
                    }
                    if (liveEdge - currentTime > VIDEO_MAX_LAG_S) {
                        video.currentTime = liveEdge - 0.3;
                    }
                } catch {
                    // Chrome throws InvalidStateError if the SourceBuffer was
                    // removed from its MediaSource before processQueue() noticed.
                }
            });
        } finally {
            attachingVideoListeners.delete(this);
        }

        if (attached && !isSuperseded()) {
            this.videoListenersAttached = true;
        }
    }

    playVideoChunk(base64Chunk, mimeType = "") {
        if (typeof base64Chunk !== "string") return;
        const trimmedChunk = base64Chunk.trim();
        if (!trimmedChunk) return;
        const mime =
            typeof mimeType === "string"
                ? mimeType.split(";", 1)[0].trim().toLowerCase()
                : "";
        if (
            mime === "video/jpeg2000" ||
            mime === "video/jpeg" ||
            mime.startsWith("image/")
        ) {
            const frameGen = (videoOutputFrameCounts.get(this) || 0) + 1;
            videoOutputFrameCounts.set(this, frameGen);
            const resetBefore = videoOutputResetCounts.get(this) || 0;
            const initBefore = videoOutputInitCounts.get(this) || 0;
            const hideBefore = videoOutputHideFrameCounts.get(this) || 0;
            const isFrameSuperseded = () =>
                (videoOutputFrameCounts.get(this) || 0) !== frameGen ||
                (videoOutputResetCounts.get(this) || 0) !== resetBefore ||
                (videoOutputInitCounts.get(this) || 0) !== initBefore ||
                (videoOutputHideFrameCounts.get(this) || 0) !== hideBefore;

            let imgEl = getAvatarFrameElement(() => !isFrameSuperseded());
            if (isFrameSuperseded()) return;
            const video = getAvatarVideoElement(() => !isFrameSuperseded());
            if (isFrameSuperseded()) return;
            /** @type {HTMLElement | null} */
            let parentElement = null;
            if (video) {
                try {
                    parentElement = video.parentElement;
                } catch (e) {
                    if (isFrameSuperseded()) return;
                    warnMediaQuietly("playVideoChunk video parentElement warning:", e);
                }
                if (isFrameSuperseded()) return;
            }
            /** @type {CSSStyleDeclaration | null} */
            let imgStyle = null;
            let imgStyleRead = false;
            if (!imgEl && parentElement) {
                /** @type {((node: Node) => Node) | null} */
                let appendChild = null;
                try {
                    const candidate = parentElement.appendChild;
                    if (typeof candidate === "function") {
                        appendChild = candidate;
                    }
                } catch (e) {
                    if (isFrameSuperseded()) return;
                    warnMediaQuietly("playVideoChunk image append warning:", e);
                }
                if (isFrameSuperseded()) return;
                if (appendChild) {
                    try {
                        const doc = globalThis.document;
                        if (isFrameSuperseded()) return;
                        if (doc) {
                            const createElement = doc.createElement;
                            if (isFrameSuperseded()) return;
                            if (typeof createElement === "function") {
                                imgEl = /** @type {HTMLImageElement | null} */ (createElement.call(doc, "img"));
                            }
                        }
                    } catch (e) {
                        if (isFrameSuperseded()) return;
                        warnMediaQuietly("playVideoChunk image create warning:", e);
                        imgEl = null;
                    }
                    if (isFrameSuperseded()) return;
                    if (imgEl) {
                        try {
                            imgEl.id = "avatar_frame_img";
                        } catch (e) {
                            if (isFrameSuperseded()) return;
                            warnMediaQuietly("playVideoChunk image id init warning:", e);
                        }
                        if (isFrameSuperseded()) return;
                        try {
                            imgStyleRead = true;
                            imgStyle = imgEl.style;
                            if (isFrameSuperseded()) return;
                            if (imgStyle) {
                                imgStyle.width = "100%";
                                imgStyle.height = "100%";
                                imgStyle.objectFit = "contain";
                            }
                        } catch (e) {
                            if (isFrameSuperseded()) return;
                            warnMediaQuietly("playVideoChunk image style init warning:", e);
                        }
                        if (isFrameSuperseded()) return;
                        try {
                            appendChild.call(parentElement, imgEl);
                        } catch (e) {
                            if (isFrameSuperseded()) return;
                            warnMediaQuietly("playVideoChunk image append warning:", e);
                            imgEl = null;
                            imgStyle = null;
                        }
                        if (isFrameSuperseded()) return;
                    }
                }
            }
            if (video) {
                try {
                    const style = video.style;
                    if (style && !isFrameSuperseded()) style.display = "none";
                } catch (e) {
                    if (isFrameSuperseded()) return;
                    warnMediaQuietly("playVideoChunk video style warning:", e);
                }
                if (isFrameSuperseded()) return;
            }
            if (imgEl) {
                const frameMime = /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : "image/jpeg";
                try {
                    const style = imgStyleRead ? imgStyle : imgEl.style;
                    if (style && !isFrameSuperseded()) style.display = "block";
                } catch (e) {
                    if (isFrameSuperseded()) return;
                    warnMediaQuietly("playVideoChunk image style warning:", e);
                }
                if (isFrameSuperseded()) return;
                try {
                    imgEl.src = `data:${frameMime};base64,${trimmedChunk}`;
                } catch (e) {
                    if (isFrameSuperseded()) return;
                    warnMediaQuietly("playVideoChunk image src warning:", e);
                }
            }
            return;
        }
        const isSuperseded = trackVideoOutputLifecycle(this);
        const resetBeforeRecord = videoOutputResetCounts.get(this) || 0;
        const initBeforeRecord = videoOutputInitCounts.get(this) || 0;
        const clearBeforeRecord = videoOutputRecordClearCounts.get(this) || 0;
        const isRecordSuperseded = () =>
            (videoOutputResetCounts.get(this) || 0) !== resetBeforeRecord ||
            (videoOutputInitCounts.get(this) || 0) !== initBeforeRecord ||
            (videoOutputRecordClearCounts.get(this) || 0) !== clearBeforeRecord;
        let arrayBuffer;
        try {
            arrayBuffer = LiveVideoOutputManager.base64ToArrayBuffer(trimmedChunk);
        } catch (error) {
            if (!isSuperseded()) {
                errorMediaQuietly("Error decoding video chunk:", error);
            }
            return;
        }
        if (isSuperseded() && isRecordSuperseded()) return;
        const byteLength = arrayBuffer.byteLength;
        if (byteLength === 0) return;
        // Recording is the user's choice and doesn't need the player.
        try {
            const recordingEnabled = this.recordingEnabled;
            if (!isRecordSuperseded() && recordingEnabled) {
                const recordingLimitReached = this.recordingLimitReached;
                if (!isRecordSuperseded() && !recordingLimitReached) {
                    const recordChunk = this.recordChunk;
                    if (!isRecordSuperseded() && typeof recordChunk === "function") {
                        recordChunk.call(this, arrayBuffer);
                    }
                }
            }
        } catch (error) {
            if (!isRecordSuperseded()) {
                warnMediaQuietly("Error recording video chunk:", error);
            }
        }
        if (isSuperseded()) return;
        if (this.playbackFailed || isSuperseded()) return;
        const unplayableDetail = this.unplayableDetail;
        if (isSuperseded()) return;
        if (unplayableDetail) {
            runVideoOutputMethod(this, "failPlayback", { args: [unplayableDetail, VIDEO_UNSUPPORTED_MESSAGE] });
            return;
        }
        const maxQueuedBytes = parseByteLimit(this.maxQueuedBytes, MAX_QUEUED_VIDEO_BYTES);
        if (isSuperseded()) return;
        const queuedBytesVersion = videoOutputQueuedBytesVersions.get(this) || 0;
        const queuedBytes = normalizeByteCount(this.queuedBytes);
        if (isSuperseded()) return;
        if (queuedBytes + byteLength > maxQueuedBytes) {
            const initialized = this.initialized;
            if (isSuperseded()) return;
            const detail = initialized
                ? `Video buffer queue exceeded ${maxQueuedBytes} bytes`
                : `MediaSource did not open before queued video exceeded ${maxQueuedBytes} bytes`;
            const userMessage = initialized ? VIDEO_STOPPED_MESSAGE : VIDEO_UNSUPPORTED_MESSAGE;
            runVideoOutputMethod(this, "failPlayback", { args: [detail, userMessage] });
            return;
        }
        let chunkQueue = this.chunkQueue;
        if (isSuperseded()) return;
        const queueLen = isArrayValue(chunkQueue) ? readArrayLength(chunkQueue) : null;
        if (isSuperseded()) return;
        if (queueLen === null) {
            chunkQueue = [];
            this.chunkQueue = chunkQueue;
            if (isSuperseded()) return;
        }
        try {
            const push = chunkQueue.push;
            if (isSuperseded()) return;
            push.call(chunkQueue, arrayBuffer);
        } catch {
            if (isSuperseded()) return;
            chunkQueue =
                queueLen === null ? [arrayBuffer] : [...copyArrayItems(chunkQueue, queueLen), arrayBuffer];
            if (isSuperseded()) return;
            this.chunkQueue = chunkQueue;
        }
        if (isSuperseded()) return;
        const baseQueuedBytes =
            queueLen === null
                ? (videoOutputQueuedBytesVersions.get(this) || 0) !== queuedBytesVersion
                    ? readCurrentVideoQueuedBytes(this, 0, queuedBytesVersion)
                    : 0
                : readCurrentVideoQueuedBytes(this, queuedBytes, queuedBytesVersion);
        if (isSuperseded()) return;
        const nextQueuedBytes = baseQueuedBytes + byteLength;
        const nextQueuedBytesVersion = bumpVideoOutputQueuedBytesVersion(this);
        this.queuedBytes = nextQueuedBytes;
        if (isSuperseded()) return;
        const processQueue = this.processQueue;
        if (isSuperseded()) return;
        processQueue.call(this, chunkQueue, nextQueuedBytes, nextQueuedBytesVersion);
    }

    /**
     * Records that MSE can't play the current stream. Reported at once if MP4
     * chunks are already waiting, else at the first one (see playVideoChunk).
     * @param {string} detail - Logged to the console when reported.
     */
    markUnplayable(detail) {
        videoOutputMarkUnplayableCounts.set(this, (videoOutputMarkUnplayableCounts.get(this) || 0) + 1);
        const isSuperseded = trackVideoOutputLifecycle(this);
        let wroteDetail = false;
        try {
            this.unplayableDetail = detail;
            wroteDetail = true;
        } catch {
            // Best effort; still drain invalid queue or report waiting chunks below.
        }
        if (isSuperseded()) return;
        const chunkQueue = readTeardownField(() => this.chunkQueue);
        if (isSuperseded()) return;
        const queueLen = isArrayValue(chunkQueue) ? readArrayLength(chunkQueue) : null;
        if (isSuperseded()) return;
        if (queueLen === null) {
            writeTeardownField(() => {
                this.chunkQueue = [];
            });
            if (isSuperseded()) return;
            bumpVideoOutputQueuedBytesVersion(this);
            writeTeardownField(() => {
                this.queuedBytes = 0;
            });
            if (isSuperseded()) return;
            if (!wroteDetail) {
                errorMediaQuietly(detail);
            }
            return;
        }
        if (queueLen > 0) {
            runVideoOutputMethod(this, "failPlayback", { args: [detail, VIDEO_UNSUPPORTED_MESSAGE] });
            return;
        }
        if (!wroteDetail) {
            errorMediaQuietly(detail);
        }
    }

    /**
     * Gives up on playing the current stream: drops queued chunks and stops
     * queuing new ones until the next initMediaSource().
     * @param {string} detail - Logged to the console.
     * @param {?string} userMessage - Passed to onPlaybackError, if set.
     */
    failPlayback(detail, userMessage) {
        const failCount = (videoOutputFailCounts.get(this) || 0) + 1;
        videoOutputFailCounts.set(this, failCount);
        const isSuperseded = trackVideoOutputLifecycle(this);
        try {
            this.chunkQueue = [];
        } catch {
            if (isSuperseded()) return;
            const existingQueue = readTeardownField(() => this.chunkQueue);
            if (isSuperseded()) return;
            if (existingQueue && isArrayValue(existingQueue)) {
                writeTeardownField(() => {
                    existingQueue.length = 0;
                });
            }
        }
        if (isSuperseded()) return;
        bumpVideoOutputQueuedBytesVersion(this);
        writeTeardownField(() => {
            this.queuedBytes = 0;
        });
        if (isSuperseded()) return;
        if (readTeardownField(() => this.playbackFailed) || isSuperseded()) return;
        writeTeardownField(() => {
            this.playbackFailed = true;
        });
        if (isSuperseded()) {
            const resetCountAtRollback = videoOutputResetCounts.get(this) || 0;
            const initCountAtRollback = videoOutputInitCounts.get(this) || 0;
            if (
                (videoOutputFailCounts.get(this) || 0) === failCount &&
                readTeardownField(() => this.playbackFailed) === true &&
                (videoOutputFailCounts.get(this) || 0) === failCount &&
                (videoOutputResetCounts.get(this) || 0) === resetCountAtRollback &&
                (videoOutputInitCounts.get(this) || 0) === initCountAtRollback
            ) {
                writeTeardownField(() => {
                    this.playbackFailed = false;
                });
            }
            return;
        }
        errorMediaQuietly(detail);
        if (userMessage) {
            invokeMediaCallbackIf(this, "onPlaybackError", () => !isSuperseded(), userMessage);
        }
    }

    /**
     * Removes a [bufferStart, removeEnd) range from a SourceBuffer.
     * @param {SourceBuffer} sourceBuffer
     * @param {number} bufferStart
     * @param {number} removeEnd
     * @returns {boolean} Whether a removal started (wait for updateend).
     */
    _removeBufferRange(sourceBuffer, bufferStart, removeEnd) {
        const isSuperseded = trackVideoOutputLifecycle(this);
        if (
            typeof bufferStart !== "number" ||
            !Number.isFinite(bufferStart) ||
            typeof removeEnd !== "number" ||
            !Number.isFinite(removeEnd) ||
            removeEnd <= bufferStart
        ) {
            return false;
        }
        try {
            const remove = sourceBuffer.remove;
            if (isSuperseded()) return false;
            remove.call(sourceBuffer, bufferStart, removeEnd);
            return true;
        } catch (e) {
            if (isSuperseded()) return false;
            warnMediaQuietly("Error trimming video buffer:", e);
            return false;
        }
    }

    /**
     * Removes played video older than keepSeconds before the playhead.
     * @param {number} keepSeconds
     * @param {TimeRanges | null} [bufferedRanges] - Already-read sourceBuffer.buffered, if available.
     * @param {SourceBuffer | null} [sourceBuffer] - Already-read this.sourceBuffer, if available.
     * @returns {boolean} Whether a removal started (wait for updateend).
     */
    trimBuffer(keepSeconds, bufferedRanges = null, sourceBuffer = null) {
        if (typeof keepSeconds !== "number" || !Number.isFinite(keepSeconds)) return false;
        const isSuperseded = trackVideoOutputLifecycle(this);
        const video = getAvatarVideoElement(() => !isSuperseded());
        if (isSuperseded()) return false;
        const sb = sourceBuffer || this.sourceBuffer;
        if (!video || !sb || isSuperseded()) return false;
        const buffered = bufferedRanges || sb.buffered;
        if (!buffered || isSuperseded()) return false;
        const bufferedLength = buffered.length;
        if (isSuperseded() || !Number.isInteger(bufferedLength) || bufferedLength <= 0) return false;
        const start = buffered.start;
        if (isSuperseded()) return false;
        const bufferStart = start.call(buffered, 0);
        if (isSuperseded() || typeof bufferStart !== "number" || !Number.isFinite(bufferStart)) return false;
        const currentTime = readVideoCurrentTime(video, () => !isSuperseded());
        if (isSuperseded() || currentTime === null) return false;
        const removeEnd = currentTime - keepSeconds;
        if (!Number.isFinite(removeEnd) || removeEnd <= bufferStart) return false;
        const removeBufferRange = this._removeBufferRange;
        if (isSuperseded()) return false;
        return removeBufferRange.call(this, sb, bufferStart, removeEnd);
    }

    /**
     * Trims back buffer if needed and appends the next queued chunk.
     * @param {ArrayBuffer[] | null} [chunkQueue] - Already-read this.chunkQueue, if available.
     * @param {number | null} [queuedBytes] - Already-read/updated this.queuedBytes, if available.
     * @param {number | null} [queuedBytesVersion] - videoOutputQueuedBytesVersions value for queuedBytes.
     */
    processQueue(chunkQueue = null, queuedBytes = null, queuedBytesVersion = null) {
        const isSuperseded = trackVideoOutputLifecycle(this);
        const resetBefore = videoOutputResetCounts.get(this) || 0;
        const initBefore = videoOutputInitCounts.get(this) || 0;
        const realFailBefore = readVideoOutputRealFailCount(this);
        const canRunFailPlayback = () =>
            (videoOutputResetCounts.get(this) || 0) === resetBefore &&
            (videoOutputInitCounts.get(this) || 0) === initBefore &&
            readVideoOutputRealFailCount(this) === realFailBefore;
        const entryQueuedBytesVersion =
            typeof queuedBytesVersion === "number"
                ? queuedBytesVersion
                : videoOutputQueuedBytesVersions.get(this) || 0;
        try {
            // mediaSource is set whenever sourceBuffer is.
            if (this.playbackFailed || isSuperseded()) return;
            if (!this.initialized || isSuperseded()) return;
            const sourceBuffer = this.sourceBuffer;
            if (!sourceBuffer || isSuperseded()) return;
            const mediaSource = this.mediaSource;
            if (!mediaSource || isSuperseded()) return;
            if (sourceBuffer.updating || isSuperseded()) return;
            // Once open, a MediaSource only leaves "open" on a playback error
            // (e.g. a decode error ends it); resetPlayer() clears it first.
            const readyState = mediaSource.readyState;
            if (isSuperseded()) return;
            if (readyState !== "open") {
                const detail = `MediaSource is ${formatMediaLabel(readyState)}`;
                runVideoOutputMethod(this, "failPlayback", {
                    args: [detail, VIDEO_STOPPED_MESSAGE],
                    shouldRun: canRunFailPlayback,
                });
                return;
            }
            // Trim in batches of VIDEO_BACK_BUFFER_S rather than on every append.
            const trimBufferIfLarge = this.trimBufferIfLarge;
            if (isSuperseded()) return;
            if (trimBufferIfLarge.call(this, sourceBuffer) || isSuperseded()) return;
            const queue = chunkQueue || this.chunkQueue;
            if (isSuperseded()) return;
            const queueLen = isArrayValue(queue) ? readArrayLength(queue) : null;
            if (isSuperseded()) return;
            if (queueLen === null) {
                writeTeardownField(() => {
                    this.chunkQueue = [];
                });
                if (isSuperseded()) return;
                bumpVideoOutputQueuedBytesVersion(this);
                writeTeardownField(() => {
                    this.queuedBytes = 0;
                });
                return;
            }
            if (queueLen > 0) {
                const appendNextChunk = this.appendNextChunk;
                if (isSuperseded()) return;
                appendNextChunk.call(this, sourceBuffer, queue, queuedBytes, entryQueuedBytesVersion);
            }
        } catch (e) {
            if (isSuperseded()) return;
            // Besides a full buffer, the SourceBuffer only throws when it can't
            // take data any more (removed from its MediaSource, or the video
            // element has an error), so later chunks would fail the same way.
            const detail = `Error appending video: ${formatMediaError(e)}`;
            if (isSuperseded()) return;
            runVideoOutputMethod(this, "failPlayback", {
                args: [detail, VIDEO_STOPPED_MESSAGE],
                shouldRun: canRunFailPlayback,
            });
        }
    }

    /**
     * Appends the oldest queued chunk; a full buffer is trimmed and the chunk retried.
     * @param {SourceBuffer} sourceBuffer - this.sourceBuffer.
     * @param {ArrayBuffer[] | null} [chunkQueue] - Already-read this.chunkQueue, if available.
     * @param {number | null} [queuedBytes] - Already-read/updated this.queuedBytes, if available.
     * @param {number | null} [queuedBytesVersion] - videoOutputQueuedBytesVersions value for queuedBytes.
     */
    appendNextChunk(sourceBuffer, chunkQueue = null, queuedBytes = null, queuedBytesVersion = null) {
        const isSuperseded = trackVideoOutputLifecycle(this);
        const entryQueuedBytesVersion =
            typeof queuedBytesVersion === "number"
                ? queuedBytesVersion
                : videoOutputQueuedBytesVersions.get(this) || 0;
        let queue = chunkQueue || this.chunkQueue;
        if (isSuperseded()) return;
        const queueLen = isArrayValue(queue) ? readArrayLength(queue) : null;
        if (isSuperseded()) return;
        if (queueLen === null) {
            this.chunkQueue = [];
            if (isSuperseded()) return;
            bumpVideoOutputQueuedBytesVersion(this);
            this.queuedBytes = 0;
            return;
        }
        if (queueLen === 0) return;
        let chunk;
        try {
            const shift = queue.shift;
            if (isSuperseded()) return;
            chunk = shift.call(queue);
        } catch {
            if (isSuperseded()) return;
            const copy = copyArrayItems(queue, queueLen);
            if (isSuperseded()) return;
            chunk = copy.shift();
            queue = copy;
            this.chunkQueue = queue;
        }
        if (isSuperseded() || !chunk) return;
        const chunkBytes = normalizeByteCount(chunk.byteLength);
        if (isSuperseded()) return;
        const currentQueuedBytes =
            typeof queuedBytes === "number"
                ? readCurrentVideoQueuedBytes(this, normalizeByteCount(queuedBytes), entryQueuedBytesVersion)
                : normalizeByteCount(this.queuedBytes);
        if (isSuperseded()) return;
        const remainingQueuedBytes = Math.max(0, currentQueuedBytes - chunkBytes);
        const remainingQueuedVersion = bumpVideoOutputQueuedBytesVersion(this);
        this.queuedBytes = remainingQueuedBytes;
        if (isSuperseded()) return;
        try {
            const appendBuffer = sourceBuffer.appendBuffer;
            if (isSuperseded()) return;
            appendBuffer.call(sourceBuffer, chunk);
        } catch (e) {
            if (isSuperseded()) return;
            const errName = mediaErrorName(e);
            if (isSuperseded()) return;
            if (errName !== "QuotaExceededError") throw e;
            // Make room and retry the same chunk on updateend.
            try {
                const unshift = queue.unshift;
                if (isSuperseded()) return;
                unshift.call(queue, chunk);
            } catch {
                if (isSuperseded()) return;
                const restLen = readArrayLength(queue);
                if (isSuperseded()) return;
                queue = restLen === null ? [chunk] : [chunk, ...copyArrayItems(queue, restLen)];
                if (isSuperseded()) return;
                this.chunkQueue = queue;
            }
            if (isSuperseded()) return;
            const baseQueuedBytesBeforeRestore = readCurrentVideoQueuedBytes(
                this,
                remainingQueuedBytes,
                remainingQueuedVersion
            );
            if (isSuperseded()) return;
            const restoredQueuedBytes = baseQueuedBytesBeforeRestore + chunkBytes;
            const restoredQueuedVersion = bumpVideoOutputQueuedBytesVersion(this);
            this.queuedBytes = restoredQueuedBytes;
            if (isSuperseded()) return;
            const trimBuffer = this.trimBuffer;
            if (isSuperseded()) return;
            const trimmed = trimBuffer.call(this, 1, null, sourceBuffer);
            if (isSuperseded() || trimmed) return;
            const dropStaleBuffer = this.dropStaleBuffer;
            if (isSuperseded()) return;
            const droppedStale = dropStaleBuffer.call(this, sourceBuffer);
            if (isSuperseded() || droppedStale) return;
            errorMediaQuietly("Video buffer full and nothing to trim; dropping chunk.");
            if (isSuperseded()) return;
            let dropped;
            try {
                const shift = queue.shift;
                if (isSuperseded()) return;
                dropped = shift.call(queue);
            } catch {
                if (isSuperseded()) return;
                const dropLen = readArrayLength(queue);
                if (isSuperseded()) return;
                const copy = dropLen === null ? [] : copyArrayItems(queue, dropLen);
                if (isSuperseded()) return;
                dropped = copy.shift();
                queue = copy;
                this.chunkQueue = queue;
            }
            if (isSuperseded()) return;
            if (dropped) {
                const droppedBytes = dropped === chunk ? chunkBytes : normalizeByteCount(dropped.byteLength);
                if (isSuperseded()) return;
                const baseQueuedBytesBeforeDrop = readCurrentVideoQueuedBytes(
                    this,
                    restoredQueuedBytes,
                    restoredQueuedVersion
                );
                if (isSuperseded()) return;
                bumpVideoOutputQueuedBytesVersion(this);
                this.queuedBytes = Math.max(0, baseQueuedBytesBeforeDrop - droppedBytes);
            }
        }
    }

    /**
     * Makes room when the playhead isn't moving (paused, autoplay blocked)
     * and so nothing is behind it to trim: removes all but the newest
     * VIDEO_BACK_BUFFER_S and moves the playhead to the live edge, so playback
     * resumes on live video instead of the buffer filling up for good.
     * @param {SourceBuffer | null} [sourceBuffer] - Already-read this.sourceBuffer, if available.
     * @returns {boolean} Whether a removal started (wait for updateend).
     */
    dropStaleBuffer(sourceBuffer = null) {
        const isSuperseded = trackVideoOutputLifecycle(this);
        const video = getAvatarVideoElement(() => !isSuperseded());
        if (isSuperseded()) return false;
        const sb = sourceBuffer || this.sourceBuffer;
        if (!video || !sb || isSuperseded()) return false;
        const buffered = sb.buffered;
        if (!buffered || isSuperseded()) return false;
        const bufferedLength = buffered.length;
        if (isSuperseded() || !Number.isInteger(bufferedLength) || bufferedLength <= 0) return false;
        const start = buffered.start;
        if (isSuperseded()) return false;
        const bufferStart = start.call(buffered, 0);
        if (isSuperseded() || typeof bufferStart !== "number" || !Number.isFinite(bufferStart)) return false;
        const end = buffered.end;
        if (isSuperseded()) return false;
        const liveEdge = end.call(buffered, bufferedLength - 1);
        if (isSuperseded() || typeof liveEdge !== "number" || !Number.isFinite(liveEdge)) return false;
        const removeEnd = liveEdge - VIDEO_BACK_BUFFER_S;
        if (!Number.isFinite(removeEnd) || removeEnd <= bufferStart) {
            return false;
        }
        try {
            const remove = sb.remove;
            if (isSuperseded()) return false;
            remove.call(sb, bufferStart, removeEnd);
        } catch (e) {
            if (isSuperseded()) return false;
            warnMediaQuietly("Error dropping stale video:", e);
            return false;
        }
        if (isSuperseded()) return false;
        try {
            const currentTime = video.currentTime;
            if (
                !isSuperseded() &&
                typeof currentTime === "number" &&
                Number.isFinite(currentTime) &&
                currentTime < removeEnd
            ) {
                video.currentTime = liveEdge - 0.3;
            }
        } catch (e) {
            if (!isSuperseded()) {
                warnMediaQuietly("Error seeking video to live edge:", e);
            }
        }
        return true;
    }

    /**
     * Trims the back buffer in batches of VIDEO_BACK_BUFFER_S once at least
     * 2 * VIDEO_BACK_BUFFER_S sits behind the playhead.
     * @param {SourceBuffer | null} [sourceBuffer] - Already-read this.sourceBuffer, if available.
     * @returns {boolean} Whether a removal started (wait for updateend).
     */
    trimBufferIfLarge(sourceBuffer = null) {
        const isSuperseded = trackVideoOutputLifecycle(this);
        const video = getAvatarVideoElement(() => !isSuperseded());
        if (isSuperseded()) return false;
        const sb = sourceBuffer || this.sourceBuffer;
        if (!video || !sb || isSuperseded()) return false;
        const buffered = sb.buffered;
        if (!buffered || isSuperseded()) return false;
        const bufferedLength = buffered.length;
        if (isSuperseded() || !Number.isInteger(bufferedLength) || bufferedLength <= 0) return false;
        const start = buffered.start;
        if (isSuperseded()) return false;
        const bufferStart = start.call(buffered, 0);
        if (isSuperseded() || typeof bufferStart !== "number" || !Number.isFinite(bufferStart)) return false;
        const currentTime = readVideoCurrentTime(video, () => !isSuperseded());
        if (
            isSuperseded() ||
            currentTime === null ||
            currentTime - bufferStart < 2 * VIDEO_BACK_BUFFER_S
        ) {
            return false;
        }
        const removeBufferRange = this._removeBufferRange;
        if (isSuperseded()) return false;
        return removeBufferRange.call(this, sb, bufferStart, currentTime - VIDEO_BACK_BUFFER_S);
    }

    /**
     * Adds a chunk to the current stream's recording, or stops recording if it
     * would take the recorded video past maxRecordedBytes.
     * @param {ArrayBuffer} chunk
     */
    recordChunk(chunk) {
        if (!chunk) return;
        const recordChunkCount = (videoOutputRecordChunkCounts.get(this) || 0) + 1;
        videoOutputRecordChunkCounts.set(this, recordChunkCount);
        const resetBefore = videoOutputResetCounts.get(this) || 0;
        const clearBefore = videoOutputRecordClearCounts.get(this) || 0;
        const initBefore = videoOutputInitCounts.get(this) || 0;
        const finishBefore = videoOutputFinishRecordingCounts.get(this) || 0;
        const finishSupersededBefore = videoOutputFinishSupersededCounts.get(this) || 0;
        const isLifecycleOrChunkSuperseded = () =>
            (videoOutputResetCounts.get(this) || 0) !== resetBefore ||
            (videoOutputRecordClearCounts.get(this) || 0) !== clearBefore ||
            (videoOutputInitCounts.get(this) || 0) !== initBefore ||
            (videoOutputRecordChunkCounts.get(this) || 0) !== recordChunkCount;
        const isRecordingSuperseded = () =>
            isLifecycleOrChunkSuperseded() ||
            (videoOutputFinishRecordingCounts.get(this) || 0) !== finishBefore ||
            (videoOutputFinishSupersededCounts.get(this) || 0) !== finishSupersededBefore;

        const byteLength = chunk.byteLength;
        if (isRecordingSuperseded()) return;
        if (!Number.isFinite(byteLength) || byteLength <= 0) return;
        const currentRecordedBytes = this.recordedBytes;
        if (isRecordingSuperseded()) return;
        const recordedBytes =
            Number.isFinite(currentRecordedBytes) && currentRecordedBytes >= 0 ? currentRecordedBytes : 0;
        const maxRecordedBytes = parseByteLimit(this.maxRecordedBytes, MAX_RECORDED_VIDEO_BYTES);
        if (isRecordingSuperseded()) return;
        if (recordedBytes + byteLength > maxRecordedBytes) {
            this.recordedBytes = recordedBytes;
            if (isRecordingSuperseded()) return;
            this.recordingLimitReached = true;
            if (isRecordingSuperseded()) return;
            // Ends the file like Disconnect does, between two chunks; this
            // stream's later chunks are all left out.
            let finishSuperseded = false;
            runVideoOutputMethod(this, "finishRecording", {
                shouldRun: () => !isRecordingSuperseded(),
                onSuperseded: () => {
                    finishSuperseded = true;
                },
            });
            const finishAfter = videoOutputFinishRecordingCounts.get(this) || 0;
            const isLimitCallbackSuperseded = () =>
                finishSuperseded ||
                (videoOutputFinishSupersededCounts.get(this) || 0) !== finishSupersededBefore ||
                isLifecycleOrChunkSuperseded() ||
                finishAfter > finishBefore + 1 ||
                (videoOutputFinishRecordingCounts.get(this) || 0) !== finishAfter;
            if (isLimitCallbackSuperseded()) return;
            const megabytes = Math.round(maxRecordedBytes / (1024 * 1024));
            invokeMediaCallbackIf(
                this,
                "onRecordingLimit",
                () => !isLimitCallbackSuperseded(),
                `Stopped saving the avatar video at ${megabytes} MB to keep the page from running out of ` +
                    "memory. The video so far is saved when you disconnect."
            );
            return;
        }
        let recordedChunks = this.recordedChunks;
        if (isRecordingSuperseded()) return;
        const recordedLen = isArrayValue(recordedChunks) ? readArrayLength(recordedChunks) : null;
        if (isRecordingSuperseded()) return;
        if (recordedLen === null) {
            recordedChunks = [];
            this.recordedChunks = recordedChunks;
            if (isRecordingSuperseded()) return;
        }
        try {
            const pushChunk = recordedChunks.push;
            if (isRecordingSuperseded()) return;
            pushChunk.call(recordedChunks, chunk);
        } catch {
            if (isRecordingSuperseded()) return;
            const priorLen = readArrayLength(recordedChunks);
            if (isRecordingSuperseded()) return;
            const nextChunks = priorLen === null ? [chunk] : [...copyArrayItems(recordedChunks, priorLen), chunk];
            if (isRecordingSuperseded()) return;
            recordedChunks = nextChunks;
            this.recordedChunks = recordedChunks;
        }
        if (isRecordingSuperseded()) return;
        this.recordedBytes = recordedBytes + byteLength;
    }

    /**
     * Closes the current stream's recording and returns the finished-recordings
     * list when a new Blob was appended, or null when nothing was finalized.
     * @returns {Blob[] | null}
     */
    _finishRecording() {
        const finishCount = (videoOutputFinishRecordingCounts.get(this) || 0) + 1;
        videoOutputFinishRecordingCounts.set(this, finishCount);
        const resetBefore = videoOutputResetCounts.get(this) || 0;
        const clearBefore = videoOutputRecordClearCounts.get(this) || 0;
        const initBefore = videoOutputInitCounts.get(this) || 0;
        const recordChunkBefore = videoOutputRecordChunkCounts.get(this) || 0;
        const isFinishSuperseded = () =>
            (videoOutputResetCounts.get(this) || 0) !== resetBefore ||
            (videoOutputRecordClearCounts.get(this) || 0) !== clearBefore ||
            (videoOutputInitCounts.get(this) || 0) !== initBefore ||
            (videoOutputFinishRecordingCounts.get(this) || 0) !== finishCount;
        const isPreClearSuperseded = () =>
            isFinishSuperseded() || (videoOutputRecordChunkCounts.get(this) || 0) !== recordChunkBefore;
        const chunks = readTeardownField(() => this.recordedChunks);
        if (isPreClearSuperseded()) return null;
        if (!chunks || !isArrayValue(chunks)) {
            writeTeardownField(() => {
                this.recordedChunks = [];
            });
            return null;
        }
        const chunkCount = readArrayLength(chunks);
        if (isPreClearSuperseded()) return null;
        if (chunkCount === null) {
            writeTeardownField(() => {
                this.recordedChunks = [];
            });
            return null;
        }
        if (chunkCount === 0) return null;
        const safeChunks = copyArrayItems(chunks, chunkCount);
        if (isPreClearSuperseded()) return null;
        try {
            this.recordedChunks = [];
        } catch {
            if (isPreClearSuperseded()) return null;
            writeTeardownField(() => {
                chunks.length = 0;
            });
        }
        if (isFinishSuperseded()) return null;
        try {
            if (safeChunks.length === 0) return null;
            const recording = new Blob(safeChunks, { type: "video/mp4" });
            if (isFinishSuperseded()) return null;
            const rawFinished = readTeardownField(() => this.finishedRecordings);
            if (isFinishSuperseded()) return null;
            /** @type {Blob[]} */
            let finishedRecordings;
            const finishedLen =
                rawFinished && isArrayValue(rawFinished) ? readArrayLength(rawFinished) : null;
            if (isFinishSuperseded()) return null;
            if (!rawFinished || finishedLen === null) {
                const emptyFinished = /** @type {Blob[]} */ ([]);
                finishedRecordings = emptyFinished;
                writeTeardownField(() => {
                    this.finishedRecordings = emptyFinished;
                });
                if (isFinishSuperseded()) return null;
            } else {
                finishedRecordings = rawFinished;
            }
            try {
                const pushRecording = finishedRecordings.push;
                if (isFinishSuperseded()) return null;
                pushRecording.call(finishedRecordings, recording);
            } catch {
                if (isFinishSuperseded()) return null;
                const priorLen = readArrayLength(finishedRecordings);
                if (isFinishSuperseded()) return null;
                const nextFinished =
                    priorLen === null ? [recording] : [...copyArrayItems(finishedRecordings, priorLen), recording];
                if (isFinishSuperseded()) return null;
                finishedRecordings = nextFinished;
                writeTeardownField(() => {
                    this.finishedRecordings = nextFinished;
                });
            }
            if (isFinishSuperseded()) return null;
            return finishedRecordings;
        } catch (error) {
            if (isFinishSuperseded()) return null;
            errorMediaQuietly("Error finalizing avatar video recording:", error);
            return null;
        }
    }

    /** Closes the current stream's recording; each stream is its own MP4. */
    finishRecording() {
        runVideoOutputMethod(this, "_finishRecording", {
            onSuperseded: () => {
                videoOutputFinishSupersededCounts.set(
                    this,
                    (videoOutputFinishSupersededCounts.get(this) || 0) + 1
                );
            },
        });
    }

    /** @returns {Blob[]} One MP4 per stream received since the last clear. */
    getRecordings() {
        const isClearedDuringFinish = trackVideoOutputRecordingClear(this);
        const finalized = runVideoOutputMethod(this, "_finishRecording", {
            shouldRun: () => !isClearedDuringFinish(),
        });
        if (!isClearedDuringFinish() && isArrayValue(finalized)) return finalized;
        const isClearedDuringRead = trackVideoOutputRecordingClear(this);
        const rawFinished = readTeardownField(() => this.finishedRecordings);
        if (isClearedDuringRead()) return [];
        const finishedLen =
            rawFinished && isArrayValue(rawFinished) ? readArrayLength(rawFinished) : null;
        if (isClearedDuringRead()) return [];
        if (!rawFinished || finishedLen === null) {
            const emptyFinished = /** @type {Blob[]} */ ([]);
            writeTeardownField(() => {
                this.finishedRecordings = emptyFinished;
            });
            return emptyFinished;
        }
        return rawFinished;
    }

    clearRecordedChunks() {
        const clearGen = (videoOutputRecordClearCounts.get(this) || 0) + 1;
        videoOutputRecordClearCounts.set(this, clearGen);
        const resetBefore = videoOutputResetCounts.get(this) || 0;
        const initBefore = videoOutputInitCounts.get(this) || 0;
        const isSuperseded = () =>
            (videoOutputRecordClearCounts.get(this) || 0) !== clearGen ||
            (videoOutputResetCounts.get(this) || 0) !== resetBefore ||
            (videoOutputInitCounts.get(this) || 0) !== initBefore;
        const clearWrites = [
            () => {
                this.recordedChunks = [];
            },
            () => {
                this.finishedRecordings = [];
            },
            () => {
                this.recordedBytes = 0;
            },
            () => {
                this.recordingLimitReached = false;
            },
        ];
        for (const write of clearWrites) {
            if (isSuperseded()) return;
            writeTeardownField(write);
        }
    }

    resetPlayer() {
        const resetGen = (videoOutputResetCounts.get(this) || 0) + 1;
        videoOutputResetCounts.set(this, resetGen);
        const initBefore = videoOutputInitCounts.get(this) || 0;
        const frameBefore = videoOutputFrameCounts.get(this) || 0;
        const isPlayerReplaced = () =>
            (videoOutputResetCounts.get(this) || 0) !== resetGen ||
            (videoOutputInitCounts.get(this) || 0) !== initBefore;
        const isFrameOrPlayerReplaced = () =>
            isPlayerReplaced() || (videoOutputFrameCounts.get(this) || 0) !== frameBefore;

        const mediaSource = readTeardownField(() => this.mediaSource);
        if (isPlayerReplaced()) return;
        const sourceBuffer = readTeardownField(() => this.sourceBuffer);
        if (isPlayerReplaced()) return;
        const objectUrl = readTeardownField(() => this.objectUrl);
        if (isPlayerReplaced()) return;
        // Clear player state before calling into MediaSource / DOM / URL APIs
        // so synchronous event handlers or throws cannot leave stale MSE state
        // or re-enter processQueue().
        const teardownWrites = [
            () => {
                this.sourceBuffer = null;
            },
            () => {
                this.mediaSource = null;
            },
            () => {
                this.objectUrl = null;
            },
            () => {
                this.initialized = false;
            },
            () => {
                this.playbackFailed = false;
            },
            () => {
                this.unplayableDetail = null;
            },
            () => {
                this.chunkQueue = [];
            },
            () => {
                bumpVideoOutputQueuedBytesVersion(this);
                this.queuedBytes = 0;
            },
        ];
        for (const write of teardownWrites) {
            if (isPlayerReplaced()) break;
            writeTeardownField(write);
        }
        if (!isPlayerReplaced()) {
            runVideoOutputMethod(this, "clearRecordedChunks", {
                shouldRun: () => !isPlayerReplaced(),
            });
        }

        if (mediaSource) {
            try {
                // endOfStream() throws while an append is in progress.
                if (mediaSource.readyState === "open") {
                    if (sourceBuffer && sourceBuffer.updating) {
                        sourceBuffer.abort();
                    }
                    mediaSource.endOfStream();
                }
            } catch (e) {
                if (!isPlayerReplaced()) {
                    warnMediaQuietly("resetPlayer endOfStream warning:", e);
                }
            }
        }
        if (!isFrameOrPlayerReplaced()) {
            runVideoOutputMethod(this, "hideAvatarFrame", {
                shouldRun: () => !isFrameOrPlayerReplaced(),
            });
        }
        if (!isFrameOrPlayerReplaced() || (objectUrl && !isPlayerReplaced())) {
            const video = getAvatarVideoElement(() => !isFrameOrPlayerReplaced());
            if (video) {
                if (!isFrameOrPlayerReplaced()) {
                    try {
                        const style = video.style;
                        if (style && !isFrameOrPlayerReplaced()) style.display = "block";
                    } catch (e) {
                        if (!isFrameOrPlayerReplaced()) {
                            warnMediaQuietly("resetPlayer video style warning:", e);
                        }
                    }
                }
                // Ending the stream doesn't stop playback: without this, the
                // buffered tail keeps playing, sound included, after Disconnect.
                // A WebRTC stream is on srcObject, which the WebRTC manager clears.
                clearMatchingVideoSrc(video, objectUrl, false, "resetPlayer", () => !isPlayerReplaced());
            }
        }
        markRevokedVideoObjectUrl(this, objectUrl);
        revokeObjectUrl(objectUrl, () => !isFrameOrPlayerReplaced());
        if (!isFrameOrPlayerReplaced()) {
            // Derived from the ended stream's stalls; the next one starts fresh.
            const recommendedBitrateElement = getDocumentElementById(
                "recommended-video-bitrate",
                () => !isFrameOrPlayerReplaced()
            );
            if (recommendedBitrateElement && !isFrameOrPlayerReplaced()) {
                try {
                    recommendedBitrateElement.textContent = "--";
                } catch (e) {
                    if (!isFrameOrPlayerReplaced()) {
                        warnMediaQuietly("resetPlayer bitrate element warning:", e);
                    }
                }
            }
        }
    }

    static base64ToArrayBuffer(base64) {
        return decodeBase64ToArrayBuffer(base64);
    }
}

// How long a WebRTC session may take to connect after the SDP answer.
const WEBRTC_CONNECT_TIMEOUT_MS = 15000;
// Default ICE gathering wait before sending the SDP offer anyway.
const WEBRTC_ICE_GATHERING_TIMEOUT_MS = 3000;
// Cap outbound camera/screen WebRTC video to 1 fps to match Gemini Live input
// expectations and prevent flooding server-side video frame selection.
const WEBRTC_MAX_VIDEO_FRAMERATE = 1;
// Longest delay setTimeout supports without overflowing a signed 32-bit int.
const WEBRTC_MAX_TIMEOUT_MS = 2 ** 31 - 1;
/**
 * Tracks active `_failConnection()` calls per manager even when the instance is
 * frozen or `this.inConnectionFailed` throws, so synchronous `close()` inside
 * `onConnectionFailed` preserves the `"failed"` metrics state.
 * @type {WeakMap<object, number>}
 */
const connectionFailureDepths = new WeakMap();

/**
 * Counts close() runs per G3RtcWebRtcManager so completeSession() and
 * startStatsPolling() can detect re-entrant close() calls across synchronous
 * timer, clock, and property callbacks.
 * @type {WeakMap<object, number>}
 */
const g3RtcCloseCounts = new WeakMap();

/**
 * Counts full close() runs (keepLocalMedia !== true) per G3RtcWebRtcManager so
 * initiateSession() and startMicrophone() can detect a re-entrant disconnect
 * during entry teardown even when a non-delegating override or getter absorbs
 * the teardown counter delta.
 * @type {WeakMap<object, number>}
 */
const g3RtcFullCloseCounts = new WeakMap();

/**
 * Counts stopStatsPolling() runs per G3RtcWebRtcManager so startStatsPolling()
 * can detect re-entrant stopStatsPolling() calls across clock, setInterval(),
 * and statsInterval setter callbacks.
 * @type {WeakMap<object, number>}
 */
const g3RtcStatsStopCounts = new WeakMap();

/**
 * Counts startStatsPolling() entries per G3RtcWebRtcManager so a nested
 * startStatsPolling() supersedes an outer arming attempt even if clearing a
 * prior statsInterval failed or was skipped.
 * @type {WeakMap<object, number>}
 */
const g3RtcStatsStartCounts = new WeakMap();

/**
 * Tracks the RTCPeerConnection observed when startStatsPolling() began so
 * completeSession() cleanup never stops a replacement pc's live stats polling.
 * @type {WeakMap<object, { hasPc: boolean, pc: RTCPeerConnection | null }>}
 */
const g3RtcStatsOwnerPcs = new WeakMap();

/**
 * Counts clearConnectTimer() runs per G3RtcWebRtcManager so completeSession()
 * can detect re-entrant clearConnectTimer() calls across setTimeout() and
 * connectTimer setter callbacks.
 * @type {WeakMap<object, number>}
 */
const g3RtcConnectTimerClearCounts = new WeakMap();

/**
 * Counts connectTimer arming entries per G3RtcWebRtcManager so a nested
 * completeSession() supersedes an outer connectTimer arming attempt.
 * @type {WeakMap<object, number>}
 */
const g3RtcConnectTimerArmCounts = new WeakMap();

/**
 * Tracks active startStatsPolling() arming frames so rollback knows which
 * interval handles stopStatsPolling() already cancelled.
 * @type {Array<{ manager: G3RtcWebRtcManager, clearedIntervals: Set<unknown> }>}
 */
const activeG3RtcStatsArms = [];

/**
 * Tracks active completeSession() connectTimer arming frames so rollback knows
 * which timeout handles clearConnectTimer() already cancelled.
 * @type {Array<{ manager: G3RtcWebRtcManager, clearedTimers: Set<unknown> }>}
 */
const activeG3RtcConnectTimerArms = [];

/**
 * Counts initiateSession() entries per G3RtcWebRtcManager so a nested
 * initiateSession() supersedes an outer session setup even if an overridden
 * close() did not run prototype close().
 * @type {WeakMap<object, number>}
 */
const g3RtcInitiateCounts = new WeakMap();

/**
 * Tracks active initiateSession() frames so catch/rollback knows which pc and
 * dataChannel handles prototype close() already closed without double-closing them.
 * @type {Array<{ manager: G3RtcWebRtcManager, closedResources: Set<unknown>, protoClosed: boolean }>}
 */
const activeG3RtcInitiates = [];

/**
 * Counts stopMicrophone() runs per G3RtcWebRtcManager so startMicrophone() and
 * _replaceTrack() can detect re-entrant stopMicrophone() calls across synchronous
 * callbacks even when the manager is frozen or micGeneration is non-writable.
 * @type {WeakMap<object, number>}
 */
const g3RtcMicStopCounts = new WeakMap();

/**
 * Counts startMicrophone() entries per G3RtcWebRtcManager so a nested
 * startMicrophone() supersedes an outer start even when _micStartToken cannot be stored.
 * @type {WeakMap<object, number>}
 */
const g3RtcMicStartCounts = new WeakMap();

/**
 * Tracks active startMicrophone() frames so rollback knows which streams
 * stopMicrophone() already stopped without double-stopping their tracks.
 * @type {Array<{ manager: G3RtcWebRtcManager, stoppedStreams: Set<unknown> }>}
 */
const activeG3RtcMicStarts = [];

/**
 * Counts detachVideoStream() runs per G3RtcWebRtcManager so attachVideoStream()
 * and _replaceTrack() can detect re-entrant detachVideoStream() calls across
 * synchronous callbacks even when the manager is frozen or videoGeneration is non-writable.
 * @type {WeakMap<object, number>}
 */
const g3RtcVideoDetachCounts = new WeakMap();

/**
 * Counts attachVideoStream() entries per G3RtcWebRtcManager so a nested
 * attachVideoStream() supersedes an outer attach even when _videoAttachToken cannot be stored.
 * @type {WeakMap<object, number>}
 */
const g3RtcVideoAttachCounts = new WeakMap();

/**
 * Counts _clearSenderTrack() runs per G3RtcWebRtcManager so
 * runWebRtcTeardownMethod() does not invoke prototype._clearSenderTrack a
 * second time when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const g3RtcClearSenderTrackCounts = new WeakMap();

/**
 * Counts _failConnection() runs per G3RtcWebRtcManager so
 * runWebRtcTeardownMethod() does not invoke prototype._failConnection a second
 * time when a throwing override already delegated to it.
 * @type {WeakMap<object, number>}
 */
const g3RtcFailConnectionCounts = new WeakMap();

/** @type {Record<string, WeakMap<object, number>>} */
const g3RtcTeardownCounters = {
    close: g3RtcCloseCounts,
    stopStatsPolling: g3RtcStatsStopCounts,
    clearConnectTimer: g3RtcConnectTimerClearCounts,
    _failConnection: g3RtcFailConnectionCounts,
    stopMicrophone: g3RtcMicStopCounts,
    detachVideoStream: g3RtcVideoDetachCounts,
    _clearSenderTrack: g3RtcClearSenderTrackCounts,
};

/**
 * Counts synthetic counter bumps made by runWebRtcTeardownMethod() for
 * non-delegating overrides so delegatedToPrototype() only reports true when
 * the prototype teardown method itself actually ran.
 * @type {Record<string, WeakMap<object, number>>}
 */
const g3RtcSyntheticTeardownCounters = {
    close: new WeakMap(),
    stopStatsPolling: new WeakMap(),
    clearConnectTimer: new WeakMap(),
    _failConnection: new WeakMap(),
    stopMicrophone: new WeakMap(),
    detachVideoStream: new WeakMap(),
    _clearSenderTrack: new WeakMap(),
};

/**
 * Returns the count of non-synthetic bumps for a G3RtcWebRtcManager teardown
 * method so `runWebRtcTeardownMethod(manager, methodName, ...)` predicates
 * still fall back to `G3RtcWebRtcManager.prototype[methodName]` after an inner
 * synthetic bump while skipping fallback when a real prototype call ran.
 * @param {object} manager
 * @param {"close" | "stopStatsPolling" | "clearConnectTimer" | "_failConnection" | "stopMicrophone" | "detachVideoStream" | "_clearSenderTrack"} methodName
 * @returns {number}
 */
function readWebRtcRealTeardownCount(manager, methodName) {
    const counterMap = Object.prototype.hasOwnProperty.call(g3RtcTeardownCounters, methodName)
        ? g3RtcTeardownCounters[methodName]
        : null;
    if (!counterMap) return 0;
    const syntheticCounterMap = Object.prototype.hasOwnProperty.call(g3RtcSyntheticTeardownCounters, methodName)
        ? g3RtcSyntheticTeardownCounters[methodName]
        : null;
    return (counterMap.get(manager) || 0) - (syntheticCounterMap ? syntheticCounterMap.get(manager) || 0 : 0);
}

/**
 * Runs a G3RtcWebRtcManager teardown or failure helper in isolation, falling
 * back to the prototype method if the property getter throws, is not a
 * function, or throws during execution (without double-running when the
 * prototype itself ran). When `options.shouldRun` is provided, aborts before
 * invoking the method, bumping the fallback counter, or running the prototype
 * fallback if `shouldRun()` becomes false, and notifies `options.onSuperseded`
 * when aborted due to supersession (including when a property getter
 * re-entrantly invokes the prototype method before returning).
 * @param {G3RtcWebRtcManager} manager
 * @param {"close" | "stopStatsPolling" | "clearConnectTimer" | "_failConnection" | "stopMicrophone" | "detachVideoStream" | "_clearSenderTrack"} methodName
 * @param {{ args?: any[], warnLabel?: string, shouldRun?: (() => boolean) | null, onSuperseded?: (() => void) | null }} [options]
 * @returns {boolean}
 */
function runWebRtcTeardownMethod(manager, methodName, options = {}) {
    const { args = [], warnLabel, shouldRun = null, onSuperseded = null } = options;
    if (shouldRun && !shouldRun()) {
        if (typeof onSuperseded === "function") onSuperseded();
        return false;
    }
    const fallback = /** @type {(...a: any[]) => any} */ (G3RtcWebRtcManager.prototype[methodName]);
    const counterMap = Object.prototype.hasOwnProperty.call(g3RtcTeardownCounters, methodName)
        ? g3RtcTeardownCounters[methodName]
        : null;
    const syntheticCounterMap = Object.prototype.hasOwnProperty.call(g3RtcSyntheticTeardownCounters, methodName)
        ? g3RtcSyntheticTeardownCounters[methodName]
        : null;
    const beforeCount = counterMap ? counterMap.get(manager) || 0 : 0;
    const beforeSyntheticCount = syntheticCounterMap ? syntheticCounterMap.get(manager) || 0 : 0;
    const beforeFullCloseCount = methodName === "close" ? g3RtcFullCloseCounts.get(manager) || 0 : 0;
    const delegatedToPrototype = () =>
        counterMap !== null &&
        (counterMap.get(manager) || 0) - beforeCount >
            (syntheticCounterMap ? (syntheticCounterMap.get(manager) || 0) - beforeSyntheticCount : 0);
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {unknown} */ (manager[methodName]);
        if (
            delegatedToPrototype() ||
            (shouldRun && ((counterMap !== null && (counterMap.get(manager) || 0) !== beforeCount) || !shouldRun()))
        ) {
            if (typeof onSuperseded === "function") onSuperseded();
            return false;
        }
        if (typeof method !== "function") {
            throw new TypeError(`${methodName} is not a function`);
        }
        called = method;
        /** @type {(...a: any[]) => any} */ (method).apply(manager, args);
        if (delegatedToPrototype()) {
            return true;
        }
        if (
            shouldRun &&
            ((counterMap !== null && (counterMap.get(manager) || 0) !== beforeCount) || !shouldRun())
        ) {
            if (typeof onSuperseded === "function") onSuperseded();
            return false;
        }
        const bumpFullClose =
            methodName === "close" &&
            (g3RtcFullCloseCounts.get(manager) || 0) === beforeFullCloseCount &&
            !readBooleanOption(args[0], "keepLocalMedia", false);
        if (delegatedToPrototype()) {
            return true;
        }
        if (
            shouldRun &&
            ((counterMap !== null && (counterMap.get(manager) || 0) !== beforeCount) || !shouldRun())
        ) {
            if (typeof onSuperseded === "function") onSuperseded();
            return false;
        }
        if (counterMap && (counterMap.get(manager) || 0) === beforeCount) {
            counterMap.set(manager, beforeCount + 1);
            if (syntheticCounterMap) {
                syntheticCounterMap.set(manager, (syntheticCounterMap.get(manager) || 0) + 1);
            }
        }
        if (bumpFullClose && (g3RtcFullCloseCounts.get(manager) || 0) === beforeFullCloseCount) {
            g3RtcFullCloseCounts.set(manager, beforeFullCloseCount + 1);
        }
        return true;
    } catch (error) {
        if (delegatedToPrototype() || (shouldRun && !shouldRun())) {
            if (typeof onSuperseded === "function" && (called === null || !delegatedToPrototype())) {
                onSuperseded();
            }
            return false;
        }
        if (warnLabel) {
            warnMediaQuietly(warnLabel, error);
            if (delegatedToPrototype() || (shouldRun && !shouldRun())) {
                if (typeof onSuperseded === "function") onSuperseded();
                return false;
            }
        }
        if (called !== fallback && typeof fallback === "function") {
            try {
                fallback.apply(manager, args);
                return true;
            } catch (fallbackError) {
                if (warnLabel && (!shouldRun || shouldRun())) {
                    warnMediaQuietly(warnLabel, fallbackError);
                }
            }
        }
        return false;
    }
}

class G3RtcWebRtcManager {
    constructor(videoPlayerElement) {
        this.videoPlayerElement = videoPlayerElement;
        this.pc = null;
        this.dataChannel = null;
        this.audioSender = null;
        this.videoSender = null;
        this.remoteStream = null;
        this.micStream = null;
        this.micGeneration = 0;
        // Internal token distinguishing overlapping startMicrophone() calls
        // from a direct micGeneration bump.
        this._micStartToken = 0;
        // Called by close(), which closes pc and drops the senders; wakes
        // pending _replaceTrack() and waitForIceGathering() calls.
        /** @type {Set<() => void>} */
        this.onSendersDropped = new Set();
        this.videoTrack = null;
        this.videoGeneration = 0;
        // Internal token distinguishing overlapping attachVideoStream() calls
        // that attach the same track from a direct videoGeneration bump.
        this._videoAttachToken = 0;
        this.statsInterval = null;
        /** @type {number | null} */
        this.connectTimer = null;
        this.hasConnected = false;
        this.inConnectionFailed = false;
        // Called when the peer connection fails, e.g. UDP is blocked.
        this.onConnectionFailed = () => {};
        // Called when the browser refuses to start playback without a click.
        this.onAutoplayBlocked = () => {};
        // Called when the microphone stops on its own (unplugged, access revoked).
        this.onMicrophoneEnded = () => {};
        this.lastBytesReceived = 0;
        this.lastBytesSent = 0;
        this.lastStatsTimeMs = 0;
    }

    /**
     * @param {string} sdp
     * @param {Map<string, string> | null | undefined} midToGroupId
     * @returns {string}
     */
    static applyG3rtcAttributesToSdp(sdp, midToGroupId) {
        if (typeof sdp !== "string") return "";
        if (!midToGroupId) return sdp;
        let getGroupId;
        try {
            getGroupId = midToGroupId.get;
        } catch {
            return sdp;
        }
        if (typeof getGroupId !== "function") return sdp;
        const lines = sdp.split("\r\n");
        const resultLines = [];
        for (const line of lines) {
            resultLines.push(line);
            if (line.startsWith("a=mid:")) {
                const mid = line.substring(6).trim();
                try {
                    const groupId = getGroupId.call(midToGroupId, mid);
                    if (groupId) {
                        resultLines.push(`a=g3rtc-attrs group-id:${groupId}`);
                    }
                } catch {
                    // Ignore throwing map lookups or unstringifiable group IDs.
                }
            }
        }
        return resultLines.join("\r\n");
    }

    /**
     * The server's answer lists candidates with an empty foundation
     * ("a=candidate: 1 udp ..."). Chrome accepts them, but Firefox drops them
     * and then has nothing to connect to. Give each one a foundation.
     * @param {string} sdp
     * @returns {string}
     */
    static fixAnswerSdp(sdp) {
        if (typeof sdp !== "string") return "";
        return sdp.replace(/^a=candidate: /gm, "a=candidate:0 ");
    }

    /**
     * Best-effort close for an RTCPeerConnection or RTCDataChannel.
     * @param {{ close?: unknown } | null | undefined} resource
     */
    static _closeQuietly(resource) {
        if (!resource) return;
        try {
            const close = resource.close;
            if (typeof close === "function") close.call(resource);
        } catch {
            // Closing is best effort; the resource is dropped either way.
        }
    }

    /** @param {{wantsVideo?: boolean} | null} [options] */
    async initiateSession(options = {}) {
        const closeCountBeforeEntry = g3RtcCloseCounts.get(this) || 0;
        const fullCloseCountBeforeEntry = g3RtcFullCloseCounts.get(this) || 0;
        const initiateCountBeforeEntry = g3RtcInitiateCounts.get(this) || 0;
        const wantsVideo = readBooleanOption(options, "wantsVideo", true);
        if (
            (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeEntry ||
            (g3RtcFullCloseCounts.get(this) || 0) !== fullCloseCountBeforeEntry ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeEntry
        ) {
            throw new Error("The WebRTC session was closed.");
        }
        const realCloseCountBeforeEntry = readWebRtcRealTeardownCount(this, "close");
        let entryCloseSuperseded = false;
        // Session resumption renegotiates; keep sending the same mic and camera.
        runWebRtcTeardownMethod(this, "close", {
            args: [{ keepLocalMedia: true }],
            shouldRun: () =>
                readWebRtcRealTeardownCount(this, "close") === realCloseCountBeforeEntry &&
                (g3RtcFullCloseCounts.get(this) || 0) === fullCloseCountBeforeEntry &&
                (g3RtcInitiateCounts.get(this) || 0) === initiateCountBeforeEntry,
            onSuperseded: () => {
                entryCloseSuperseded = true;
            },
        });

        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const fullCloseCountAfterEntry = g3RtcFullCloseCounts.get(this) || 0;
        const initiateCountAfterEntry = g3RtcInitiateCounts.get(this) || 0;
        if (
            entryCloseSuperseded ||
            initiateCountAfterEntry !== initiateCountBeforeEntry ||
            fullCloseCountAfterEntry !== fullCloseCountBeforeEntry ||
            closeCount > closeCountBeforeEntry + 1
        ) {
            throw new Error("The WebRTC session was closed.");
        }
        const initiateCount = initiateCountAfterEntry + 1;
        g3RtcInitiateCounts.set(this, initiateCount);

        const pc = new RTCPeerConnection({
            iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        });
        const initRecord = { manager: this, closedResources: new Set(), protoClosed: false };
        activeG3RtcInitiates.push(initRecord);
        let failed = false;
        let pcAttempted = false;
        let pcAssigned = false;
        /** @type {RTCDataChannel | null} */
        let createdDataChannel = null;
        let dataChannelAttempted = false;
        let dataChannelAssigned = false;
        /** @type {RTCRtpSender | null} */
        let sendAudioSender = null;
        /** @type {RTCRtpSender | null} */
        let sendVideoSender = null;
        /** @type {MediaStream | null} */
        let remoteStream = null;
        const isSuperseded = () =>
            (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCount;
        let pcHadOwnData = false;
        let pcSwapped = false;
        const isDataPcChanged = () => {
            if (pcSwapped) return true;
            if (isOwnDataFieldChanged(this, "pc", pc, pcHadOwnData, true)) {
                pcSwapped = true;
                return true;
            }
            return false;
        };
        const isSessionOpen = () => !isSuperseded() && !isDataPcChanged();
        // close() (e.g. Disconnect) or a newer initiateSession() may run while
        // this sets up or awaits; stop then instead of touching the newer connection.
        const ensureOpen = () => {
            if (isSuperseded() || isDataPcChanged()) {
                throw new Error("The WebRTC session was closed.");
            }
            if (this.pc !== pc) {
                pcSwapped = true;
                throw new Error("The WebRTC session was closed.");
            }
            if (isSuperseded() || isDataPcChanged()) {
                throw new Error("The WebRTC session was closed.");
            }
        };
        const closeResourceOnce = (/** @type {{ close?: unknown } | null | undefined} */ resource) => {
            if (!resource || initRecord.closedResources.has(resource)) return;
            initRecord.closedResources.add(resource);
            G3RtcWebRtcManager._closeQuietly(resource);
        };
        const clearOwnedField = (
            /** @type {"pc" | "dataChannel" | "audioSender" | "videoSender" | "remoteStream"} */ fieldName,
            /** @type {unknown} */ expectedValue
        ) => {
            if (!expectedValue || (g3RtcInitiateCounts.get(this) || 0) !== initiateCount) return false;
            const closeBeforeRead = g3RtcCloseCounts.get(this) || 0;
            try {
                if (
                    this[fieldName] === expectedValue &&
                    (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
                    (g3RtcCloseCounts.get(this) || 0) === closeBeforeRead
                ) {
                    writeTeardownField(() => {
                        this[fieldName] = null;
                    });
                    return true;
                }
            } catch {
                // Unreadable getter on a superseded session; do not clobber a replacement.
            }
            return false;
        };

        try {
            if (isSuperseded()) {
                throw new Error("The WebRTC session was closed.");
            }
            pcAttempted = true;
            this.pc = pc;
            ensureOpen();
            pcAssigned = true;
            try {
                const pcDesc = Object.getOwnPropertyDescriptor(this, "pc");
                pcHadOwnData = Boolean(pcDesc && "value" in pcDesc);
            } catch {
                pcSwapped = true;
                throw new Error("The WebRTC session was closed.");
            }
            // close() above showed "closed"; this connection is still being set up.
            G3RtcWebRtcManager.showState("negotiating", isSessionOpen);
            ensureOpen();
            const isPcOwned = () => {
                if (isSuperseded() || isDataPcChanged()) return false;
                if (readTeardownField(() => this.pc) !== pc) {
                    pcSwapped = true;
                    return false;
                }
                return !isSuperseded() && !isDataPcChanged();
            };
            pc.onconnectionstatechange = () => {
                if (!isPcOwned()) return; // A newer session replaced this one.
                const state = readPeerConnectionState(pc);
                if (!state || !isPcOwned()) return;
                logMediaQuietly("[WebRTC] connectionState:", state);
                if (!isPcOwned()) return; // A newer session replaced this one.
                if (state === "failed") {
                    failed = true;
                    const connectTimerArmCount = g3RtcConnectTimerArmCounts.get(this) || 0;
                    const realConnectTimerClearCount = readWebRtcRealTeardownCount(this, "clearConnectTimer");
                    runWebRtcTeardownMethod(this, "clearConnectTimer", {
                        shouldRun: () =>
                            isPcOwned() &&
                            (g3RtcConnectTimerArmCounts.get(this) || 0) === connectTimerArmCount &&
                            readWebRtcRealTeardownCount(this, "clearConnectTimer") === realConnectTimerClearCount,
                    });
                    if (!isPcOwned()) return;
                    runWebRtcTeardownMethod(this, "_failConnection", {
                        warnLabel: "[WebRTC] connectionState failure handler error:",
                        shouldRun: isPcOwned,
                    });
                    return;
                }
                G3RtcWebRtcManager.showState(state, isPcOwned);
                if (!isPcOwned()) return;
                if (state === "connected") {
                    writeTeardownField(() => {
                        this.hasConnected = true;
                    });
                    if (!isPcOwned()) return;
                    // The connect timeout only covers getting connected. A later
                    // drop shows as "disconnected", which can recover, and then
                    // "failed" if it doesn't.
                    const connectTimerArmCount = g3RtcConnectTimerArmCounts.get(this) || 0;
                    const realConnectTimerClearCount = readWebRtcRealTeardownCount(this, "clearConnectTimer");
                    runWebRtcTeardownMethod(this, "clearConnectTimer", {
                        shouldRun: () =>
                            isPcOwned() &&
                            (g3RtcConnectTimerArmCounts.get(this) || 0) === connectTimerArmCount &&
                            readWebRtcRealTeardownCount(this, "clearConnectTimer") === realConnectTimerClearCount,
                    });
                }
            };
            ensureOpen();

            const createDataChannel = pc.createDataChannel;
            ensureOpen();
            createdDataChannel = createDataChannel.call(pc, "g3rtc-media-stats");
            ensureOpen();
            dataChannelAttempted = true;
            this.dataChannel = createdDataChannel;
            ensureOpen();
            dataChannelAssigned = this.dataChannel === createdDataChannel;

            const transceiverToGroupId = new Map();
            const sendStreamGroupId = randomId();
            ensureOpen();

            const addSendAudioTransceiver = pc.addTransceiver;
            ensureOpen();
            const sendAudioTransceiver = addSendAudioTransceiver.call(pc, "audio", {
                direction: "sendonly",
            });
            ensureOpen();
            sendAudioSender = sendAudioTransceiver.sender;
            ensureOpen();
            this.audioSender = sendAudioSender;
            ensureOpen();
            transceiverToGroupId.set(sendAudioTransceiver, sendStreamGroupId);

            const addSendVideoTransceiver = pc.addTransceiver;
            ensureOpen();
            const sendVideoTransceiver = addSendVideoTransceiver.call(pc, "video", {
                direction: "sendonly",
                sendEncodings: [{ maxFramerate: WEBRTC_MAX_VIDEO_FRAMERATE }],
            });
            ensureOpen();
            sendVideoSender = sendVideoTransceiver.sender;
            ensureOpen();
            this.videoSender = sendVideoSender;
            ensureOpen();
            /** @type {PropertyDescriptor | null} */
            let sendVideoSenderDesc = null;
            try {
                sendVideoSenderDesc = Object.getOwnPropertyDescriptor(this, "videoSender") || null;
            } catch {
                sendVideoSenderDesc = null;
            }
            const sendVideoSenderHadOwnData = Boolean(sendVideoSenderDesc && "value" in sendVideoSenderDesc);
            const sendVideoSenderHadOwnProp = Boolean(sendVideoSenderDesc);
            let sendVideoSenderChanged = false;
            const isDataSendVideoSenderChanged = () => {
                if (sendVideoSenderChanged) return true;
                if (!sendVideoSender) return false;
                if (
                    isOwnDataFieldChanged(
                        this,
                        "videoSender",
                        sendVideoSender,
                        sendVideoSenderHadOwnData,
                        true
                    )
                ) {
                    sendVideoSenderChanged = true;
                    return true;
                }
                if (sendVideoSenderHadOwnProp) {
                    try {
                        if (!Object.getOwnPropertyDescriptor(this, "videoSender")) {
                            sendVideoSenderChanged = true;
                            return true;
                        }
                    } catch {
                        sendVideoSenderChanged = true;
                        return true;
                    }
                }
                return false;
            };
            const isSendVideoSenderChanged = () => {
                if (sendVideoSenderChanged || isDataSendVideoSenderChanged()) return true;
                if (!sendVideoSender) return false;
                if (readTeardownField(() => this.videoSender) !== sendVideoSender) {
                    sendVideoSenderChanged = true;
                    return true;
                }
                return isDataSendVideoSenderChanged();
            };
            transceiverToGroupId.set(sendVideoTransceiver, sendStreamGroupId);

            const micStopCount = g3RtcMicStopCounts.get(this) || 0;
            const micStartCount = g3RtcMicStartCounts.get(this) || 0;
            const isDataMicGenerationChanged = createOwnDataChangeChecker(this, "micGeneration");
            let supersededByMicGeneration = false;
            const isMicGenerationChanged = () => {
                if (isDataMicGenerationChanged()) {
                    supersededByMicGeneration = true;
                }
                return supersededByMicGeneration;
            };
            const isMicChanged = () =>
                (g3RtcMicStopCounts.get(this) || 0) !== micStopCount ||
                (g3RtcMicStartCounts.get(this) || 0) !== micStartCount ||
                isMicGenerationChanged();
            const micStream = this.micStream;
            isMicChanged();
            ensureOpen();
            const micTracks = isMicChanged()
                ? []
                : readStreamTracksSafe(
                      micStream,
                      "getAudioTracks",
                      "microphone",
                      () =>
                          isSessionOpen() &&
                          !isMicChanged() &&
                          isPcOwned() &&
                          !isMicChanged()
                  );
            isMicChanged();
            ensureOpen();
            /** @type {MediaStreamTrack | null} */
            let micTrack = null;
            if (!isMicChanged()) {
                for (const track of micTracks) {
                    const trackLive = readTrackReadyState(track) === "live";
                    if (isMicChanged() || !isSessionOpen()) {
                        break;
                    }
                    if (trackLive) {
                        micTrack = track;
                        break;
                    }
                }
            }
            ensureOpen();
            if (micTrack && !isMicChanged()) {
                const replaceTrack = this._replaceTrack;
                isMicChanged();
                ensureOpen();
                if (!isMicChanged()) {
                    try {
                        await awaitOwnedMediaValue(
                            replaceTrack.call(this, sendAudioSender, micTrack, isMicChanged),
                            () => isSessionOpen() && !isMicChanged(),
                            { fallbackNativePromise: true }
                        );
                    } catch (error) {
                        isMicChanged();
                        ensureOpen();
                        if (!isMicChanged()) {
                            throw error;
                        }
                    }
                    ensureOpen();
                }
            }
            const videoDetachCount = g3RtcVideoDetachCounts.get(this) || 0;
            const videoAttachCount = g3RtcVideoAttachCounts.get(this) || 0;
            const isDataVideoGenerationChanged = createOwnDataChangeChecker(this, "videoGeneration");
            let supersededByVideoGeneration = false;
            const isVideoGenerationChanged = () => {
                if (isDataVideoGenerationChanged()) {
                    supersededByVideoGeneration = true;
                }
                return supersededByVideoGeneration;
            };
            const isVideoChanged = () =>
                (g3RtcVideoDetachCounts.get(this) || 0) !== videoDetachCount ||
                (g3RtcVideoAttachCounts.get(this) || 0) !== videoAttachCount ||
                isVideoGenerationChanged();
            const videoTrack = this.videoTrack;
            isVideoChanged();
            isDataSendVideoSenderChanged();
            ensureOpen();
            const videoTrackLive = !isVideoChanged() && readTrackReadyState(videoTrack) === "live";
            isVideoChanged();
            isDataSendVideoSenderChanged();
            ensureOpen();
            if (videoTrackLive && !isVideoChanged()) {
                const replaceTrack = this._replaceTrack;
                isVideoChanged();
                isDataSendVideoSenderChanged();
                ensureOpen();
                if (!isVideoChanged()) {
                    let videoReplaceSuperseded = false;
                    try {
                        const replaceResult = await awaitOwnedMediaValue(
                            replaceTrack.call(this, sendVideoSender, videoTrack, () => {
                                isDataSendVideoSenderChanged();
                                return isVideoChanged();
                            }),
                            () => {
                                isDataSendVideoSenderChanged();
                                return isSessionOpen() && !isVideoChanged();
                            },
                            { fallbackNativePromise: true }
                        );
                        videoReplaceSuperseded = Boolean(replaceResult.superseded);
                    } catch (error) {
                        isVideoChanged();
                        isDataSendVideoSenderChanged();
                        ensureOpen();
                        if (!isVideoChanged()) {
                            throw error;
                        }
                    }
                    isVideoChanged();
                    isDataSendVideoSenderChanged();
                    ensureOpen();
                    if (
                        !videoReplaceSuperseded &&
                        !isVideoChanged() &&
                        !isSendVideoSenderChanged() &&
                        isSessionOpen() &&
                        !isVideoChanged() &&
                        isPcOwned()
                    ) {
                        await G3RtcWebRtcManager.prototype._applyVideoSenderMaxFramerate.call(
                            this,
                            sendVideoSender,
                            WEBRTC_MAX_VIDEO_FRAMERATE,
                            () =>
                                !isSessionOpen() ||
                                isVideoChanged() ||
                                !isPcOwned() ||
                                isSendVideoSenderChanged() ||
                                !isSessionOpen() ||
                                isVideoChanged()
                        );
                        ensureOpen();
                    }
                }
            }

            remoteStream = new MediaStream();
            ensureOpen();
            this.remoteStream = remoteStream;
            ensureOpen();
            const recvGroupId = remoteStream.id || randomId();
            ensureOpen();

            const addRecvAudioTransceiver = pc.addTransceiver;
            ensureOpen();
            const recvAudioTransceiver = addRecvAudioTransceiver.call(pc, "audio", {
                direction: "recvonly",
            });
            ensureOpen();
            const addRecvAudioTrack = remoteStream.addTrack;
            ensureOpen();
            const recvAudioReceiver = recvAudioTransceiver.receiver;
            ensureOpen();
            const recvAudioTrack = recvAudioReceiver.track;
            ensureOpen();
            addRecvAudioTrack.call(remoteStream, recvAudioTrack);
            ensureOpen();
            transceiverToGroupId.set(recvAudioTransceiver, recvGroupId);

            if (wantsVideo) {
                const addRecvVideoTransceiver = pc.addTransceiver;
                ensureOpen();
                const recvVideoTransceiver = addRecvVideoTransceiver.call(pc, "video", {
                    direction: "recvonly",
                });
                ensureOpen();
                const addRecvVideoTrack = remoteStream.addTrack;
                ensureOpen();
                const recvVideoReceiver = recvVideoTransceiver.receiver;
                ensureOpen();
                const recvVideoTrack = recvVideoReceiver.track;
                ensureOpen();
                addRecvVideoTrack.call(remoteStream, recvVideoTrack);
                ensureOpen();
                transceiverToGroupId.set(recvVideoTransceiver, recvGroupId);
            }

            const setLocalDescription = /** @type {() => Promise<void>} */ (pc.setLocalDescription);
            ensureOpen();
            const localDescResult = await awaitOwnedMediaValue(setLocalDescription.call(pc), isSessionOpen, {
                fallbackNativePromise: true,
                settleSupersededNativePromise: true,
            });
            if (localDescResult.superseded) {
                throw new Error("The WebRTC session was closed.");
            }
            ensureOpen();
            const waitForIceGathering = this.waitForIceGathering;
            ensureOpen();
            const iceResult = await awaitOwnedMediaValue(
                waitForIceGathering.call(this, WEBRTC_ICE_GATHERING_TIMEOUT_MS),
                isSessionOpen,
                {
                    fallbackNativePromise: true,
                    settleSupersededNativePromise: true,
                }
            );
            if (iceResult.superseded) {
                throw new Error("The WebRTC session was closed.");
            }
            ensureOpen();
            const setFinalLocalDescription = /** @type {() => Promise<void>} */ (
                pc.setLocalDescription
            );
            ensureOpen();
            const finalLocalDescResult = await awaitOwnedMediaValue(setFinalLocalDescription.call(pc), isSessionOpen, {
                fallbackNativePromise: true,
                settleSupersededNativePromise: true,
            });
            if (finalLocalDescResult.superseded) {
                throw new Error("The WebRTC session was closed.");
            }
            ensureOpen();

            const midToGroupId = new Map();
            for (const [transceiver, groupId] of transceiverToGroupId.entries()) {
                const mid = transceiver.mid;
                ensureOpen();
                if (mid) {
                    midToGroupId.set(mid, groupId);
                }
            }

            const localDescription = pc.localDescription;
            ensureOpen();
            const rawSdp = localDescription ? localDescription.sdp : "";
            ensureOpen();
            return G3RtcWebRtcManager.applyG3rtcAttributesToSdp(rawSdp, midToGroupId);
        } catch (error) {
            if (!pcAssigned) {
                if (pcAttempted && (g3RtcInitiateCounts.get(this) || 0) === initiateCount) {
                    const closeBeforePcRead = g3RtcCloseCounts.get(this) || 0;
                    clearOwnedMediaField(
                        this,
                        "pc",
                        pc,
                        () => !isSuperseded(),
                        () =>
                            (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
                            (g3RtcCloseCounts.get(this) || 0) === closeBeforePcRead
                    );
                }
                closeResourceOnce(pc);
                throw error;
            }
            if (createdDataChannel && !dataChannelAssigned) {
                if (dataChannelAttempted && (g3RtcInitiateCounts.get(this) || 0) === initiateCount) {
                    const closeBeforeDcRead = g3RtcCloseCounts.get(this) || 0;
                    clearOwnedMediaField(
                        this,
                        "dataChannel",
                        createdDataChannel,
                        () => {
                            if (isSuperseded()) return false;
                            try {
                                const currentPc = this.pc;
                                if (currentPc && currentPc !== pc) {
                                    return false;
                                }
                            } catch {
                                // Unreadable pc too; still clear unless superseded during the read.
                            }
                            return !isSuperseded();
                        },
                        () =>
                            (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
                            (g3RtcCloseCounts.get(this) || 0) === closeBeforeDcRead
                    );
                }
                closeResourceOnce(createdDataChannel);
            }
            const cleanupSupersededOrUnowned = () => {
                clearOwnedField("audioSender", sendAudioSender);
                clearOwnedField("videoSender", sendVideoSender);
                clearOwnedField("remoteStream", remoteStream);
                if (createdDataChannel && dataChannelAssigned) {
                    clearOwnedField("dataChannel", createdDataChannel);
                    closeResourceOnce(createdDataChannel);
                }
                clearOwnedField("pc", pc);
                closeResourceOnce(pc);
            };
            if (isSuperseded() || isDataPcChanged()) {
                cleanupSupersededOrUnowned();
                throw error;
            }
            let ownsPc;
            let closeWillSeePc = false;
            try {
                ownsPc = this.pc === pc;
                closeWillSeePc = ownsPc;
            } catch {
                ownsPc = true;
            }
            if (isSuperseded() || isDataPcChanged() || !ownsPc) {
                if (!ownsPc) pcSwapped = true;
                cleanupSupersededOrUnowned();
                throw error;
            }
            let closeWillSeeDataChannel = false;
            if (createdDataChannel && dataChannelAssigned && !isSuperseded() && !isDataPcChanged()) {
                try {
                    closeWillSeeDataChannel = this.dataChannel === createdDataChannel;
                } catch {
                    closeWillSeeDataChannel = false;
                }
            }
            if (isSuperseded() || isDataPcChanged()) {
                cleanupSupersededOrUnowned();
                throw error;
            }
            const realCloseCountBeforeCatchClose = readWebRtcRealTeardownCount(this, "close");
            const pcClosedByClose = runWebRtcTeardownMethod(this, "close", {
                args: [{ keepLocalMedia: true, markClosed: !failed }],
                shouldRun: () =>
                    readWebRtcRealTeardownCount(this, "close") === realCloseCountBeforeCatchClose &&
                    (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
                    !isDataPcChanged(),
            });
            if (pcClosedByClose) {
                if (
                    createdDataChannel &&
                    dataChannelAssigned &&
                    (!closeWillSeeDataChannel || initRecord.protoClosed)
                ) {
                    closeResourceOnce(createdDataChannel);
                }
                if (!closeWillSeePc || initRecord.protoClosed) {
                    closeResourceOnce(pc);
                }
            } else if (isSuperseded() || isDataPcChanged()) {
                cleanupSupersededOrUnowned();
            } else {
                if (createdDataChannel && dataChannelAssigned) {
                    let clearDataChannelField = true;
                    try {
                        clearDataChannelField = this.dataChannel === createdDataChannel;
                    } catch {
                        // Best effort: getter threw after assignment; clear unless a
                        // replacement peer connection owns the manager, and still close below.
                        if (isSuperseded() || isDataPcChanged()) {
                            clearDataChannelField = false;
                        } else {
                            try {
                                const currentPc = this.pc;
                                if (isSuperseded() || isDataPcChanged() || (currentPc && currentPc !== pc)) {
                                    clearDataChannelField = false;
                                }
                            } catch {
                                if (isSuperseded() || isDataPcChanged()) {
                                    clearDataChannelField = false;
                                }
                                // Unreadable pc too; still clear below unless superseded.
                            }
                        }
                    }
                    if (clearDataChannelField && !isSuperseded() && !isDataPcChanged()) {
                        writeTeardownField(() => {
                            this.dataChannel = null;
                        });
                    }
                    closeResourceOnce(createdDataChannel);
                }
                let stillOwnsPc = !isSuperseded() && !isDataPcChanged();
                if (stillOwnsPc) {
                    try {
                        stillOwnsPc = this.pc === pc;
                    } catch {
                        // Best effort: getter threw after assignment, so clear and close below.
                    }
                }
                if (stillOwnsPc && !isSuperseded() && !isDataPcChanged()) {
                    writeTeardownField(() => {
                        this.pc = null;
                    });
                }
                closeResourceOnce(pc);
            }
            throw error;
        } finally {
            const idx = activeG3RtcInitiates.lastIndexOf(initRecord);
            if (idx !== -1) activeG3RtcInitiates.splice(idx, 1);
        }
    }

    /**
     * Waits for ICE gathering to finish or up to `timeoutMs` ms (default 3000,
     * capped at WEBRTC_MAX_TIMEOUT_MS). Non-finite, non-positive, or non-number
     * values fall back to WEBRTC_ICE_GATHERING_TIMEOUT_MS.
     * @param {number} [timeoutMs]
     */
    waitForIceGathering(timeoutMs = WEBRTC_ICE_GATHERING_TIMEOUT_MS) {
        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        const isClosed = () =>
            (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCount;
        let pcSwapped = false;
        let pcHadOwnDataBefore = false;
        try {
            const pcDescBefore = Object.getOwnPropertyDescriptor(this, "pc");
            pcHadOwnDataBefore = Boolean(pcDescBefore && "value" in pcDescBefore);
        } catch {
            pcSwapped = true;
        }
        if (pcSwapped || isClosed()) {
            return Promise.resolve();
        }
        const pc = this.pc;
        if (!pc || isClosed()) {
            return Promise.resolve();
        }
        let pcHadOwnDataAfter = false;
        try {
            const pcDescAfter = Object.getOwnPropertyDescriptor(this, "pc");
            pcHadOwnDataAfter = Boolean(pcDescAfter && "value" in pcDescAfter);
        } catch {
            pcSwapped = true;
        }
        const pcHadOwnData = pcHadOwnDataBefore || pcHadOwnDataAfter;
        const isPcSwapped = () => {
            if (pcSwapped) return true;
            // Check a plain own data property without re-invoking a one-shot
            // this.pc getter during setup.
            if (isOwnDataFieldChanged(this, "pc", pc, pcHadOwnData, true)) {
                pcSwapped = true;
                return true;
            }
            return false;
        };
        if (isPcSwapped()) {
            return Promise.resolve();
        }
        let initialState;
        try {
            initialState = pc.iceGatheringState;
        } catch {
            return Promise.resolve();
        }
        if (initialState === "complete" || isClosed() || isPcSwapped()) {
            return Promise.resolve();
        }
        const effectiveTimeoutMs =
            typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
                ? Math.min(timeoutMs, WEBRTC_MAX_TIMEOUT_MS)
                : WEBRTC_ICE_GATHERING_TIMEOUT_MS;
        return /** @type {Promise<void>} */ (new Promise((resolve) => {
            let settled = false;
            /** @type {ReturnType<typeof setTimeout> | null} */
            let timer = null;
            let timerFired = false;
            let timerDisarmed = false;
            /** @type {Set<() => void> | null} */
            let registeredSendersDropped = null;
            const isClosedOrCompleted = () => {
                if (settled || isClosed() || isPcSwapped()) return true;
                let state;
                try {
                    state = pc.iceGatheringState;
                } catch {
                    return true;
                }
                return settled || state === "complete" || isClosed() || isPcSwapped();
            };
            const checkState = () => {
                if (settled || isClosed() || isPcSwapped()) {
                    finish();
                    return;
                }
                if (readTeardownField(() => this.pc) !== pc) {
                    pcSwapped = true;
                    finish();
                    return;
                }
                if (settled || isClosed() || isPcSwapped()) {
                    finish();
                    return;
                }
                let state;
                try {
                    state = pc.iceGatheringState;
                } catch {
                    finish();
                    return;
                }
                if (state === "complete" || isClosed() || isPcSwapped()) {
                    finish();
                }
            };
            const finish = () => {
                if (settled) return;
                settled = true;
                const isFinishSuperseded = () => isClosed() || isPcSwapped();
                const activeTimer = timer;
                timer = null;
                if (!timerFired && activeTimer !== null && activeTimer !== undefined) {
                    try {
                        clearTimeout(activeTimer);
                    } catch {
                        // Best effort; continue listener cleanup and resolve.
                    }
                }
                const sendersDropped = registeredSendersDropped;
                registeredSendersDropped = null;
                if (sendersDropped) {
                    try {
                        const remove = sendersDropped.delete;
                        if (typeof remove === "function") {
                            remove.call(sendersDropped, finish);
                        }
                    } catch (error) {
                        if (!isFinishSuperseded()) {
                            warnMediaQuietly("[WebRTC] Error removing sender-dropped listener:", error);
                        }
                    }
                }
                try {
                    const removeEventListener = pc.removeEventListener;
                    if (typeof removeEventListener === "function") {
                        removeEventListener.call(pc, "icegatheringstatechange", checkState);
                    }
                } catch (error) {
                    if (!isFinishSuperseded()) {
                        warnMediaQuietly("[WebRTC] Error removing icegatheringstatechange listener:", error);
                    }
                } finally {
                    resolve();
                }
            };
            try {
                const addEventListener = pc.addEventListener;
                if (typeof addEventListener !== "function" || isClosedOrCompleted()) {
                    resolve();
                    return;
                }
                addEventListener.call(pc, "icegatheringstatechange", checkState);
            } catch (error) {
                if (!isClosedOrCompleted()) {
                    warnMediaQuietly("[WebRTC] Error listening for icegatheringstatechange:", error);
                }
                resolve();
                return;
            }
            if (settled) return;
            if (isClosedOrCompleted()) {
                finish();
                return;
            }
            try {
                const armedTimer = setTimeout(() => {
                    if (timerDisarmed) return;
                    timerFired = true;
                    timer = null;
                    finish();
                }, effectiveTimeoutMs);
                if (!timerFired) {
                    timer = armedTimer;
                }
            } catch (error) {
                timerDisarmed = true;
                if (!isClosedOrCompleted()) {
                    warnMediaQuietly("[WebRTC] Error scheduling ICE gathering timeout:", error);
                }
                finish();
                return;
            }
            if (settled) {
                timerDisarmed = true;
                const activeTimer = timer;
                timer = null;
                if (!timerFired && activeTimer !== null && activeTimer !== undefined) {
                    try {
                        clearTimeout(activeTimer);
                    } catch {
                        // Best effort.
                    }
                }
                return;
            }
            if (isClosedOrCompleted()) {
                finish();
                return;
            }
            /** @type {Set<() => void> | null} */
            let sendersDroppedCandidate = null;
            let addCalled = false;
            try {
                const onSendersDropped = this.onSendersDropped;
                if (settled) return;
                if (isClosedOrCompleted()) {
                    finish();
                    return;
                }
                const add = onSendersDropped ? onSendersDropped.add : null;
                if (settled) return;
                if (isClosedOrCompleted()) {
                    finish();
                    return;
                }
                if (typeof add === "function") {
                    sendersDroppedCandidate = onSendersDropped;
                    addCalled = true;
                    add.call(onSendersDropped, finish);
                    if (settled) {
                        try {
                            const remove = onSendersDropped.delete;
                            if (typeof remove === "function") {
                                remove.call(onSendersDropped, finish);
                            }
                        } catch (error) {
                            if (!isClosed() && !isPcSwapped()) {
                                warnMediaQuietly("[WebRTC] Error removing sender-dropped listener:", error);
                            }
                        }
                    } else {
                        registeredSendersDropped = onSendersDropped;
                        if (isClosedOrCompleted()) {
                            finish();
                        }
                    }
                }
            } catch (error) {
                if (!isClosedOrCompleted()) {
                    warnMediaQuietly("[WebRTC] Error registering sender-dropped listener:", error);
                }
                if (addCalled && sendersDroppedCandidate && !registeredSendersDropped) {
                    if (settled) {
                        try {
                            const remove = sendersDroppedCandidate.delete;
                            if (typeof remove === "function") {
                                remove.call(sendersDroppedCandidate, finish);
                            }
                        } catch (removeError) {
                            if (!isClosed() && !isPcSwapped()) {
                                warnMediaQuietly("[WebRTC] Error removing sender-dropped listener:", removeError);
                            }
                        }
                    } else {
                        registeredSendersDropped = sendersDroppedCandidate;
                        if (isClosedOrCompleted()) {
                            finish();
                        }
                    }
                } else if (!settled && isClosedOrCompleted()) {
                    finish();
                }
            }
        }));
    }

    async completeSession(answerSdp) {
        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        const isSessionOwned = () =>
            (g3RtcCloseCounts.get(this) || 0) === closeCount &&
            (g3RtcInitiateCounts.get(this) || 0) === initiateCount;
        const pc = this.pc;
        if (!isSessionOwned()) return;
        if (!pc) {
            throw new Error("RTCPeerConnection is not initialized");
        }
        let pcHadOwnData = false;
        let pcSwapped = false;
        try {
            const pcDesc = Object.getOwnPropertyDescriptor(this, "pc");
            pcHadOwnData = Boolean(pcDesc && "value" in pcDesc);
        } catch {
            pcSwapped = true;
        }
        const isDataPcChanged = () => {
            if (pcSwapped) return true;
            if (isOwnDataFieldChanged(this, "pc", pc, pcHadOwnData, true)) {
                pcSwapped = true;
                return true;
            }
            return false;
        };
        const isPcMatching = () => {
            if (pcSwapped || isDataPcChanged()) return false;
            if (readTeardownField(() => this.pc) !== pc) {
                pcSwapped = true;
                return false;
            }
            return !isDataPcChanged();
        };
        const isSessionStillOwned = () =>
            !pcSwapped && isSessionOwned() && isPcMatching() && isSessionOwned();
        if (!isSessionStillOwned()) return;
        const setRemoteDescription = /** @type {(desc: RTCSessionDescriptionInit) => Promise<void>} */ (
            pc.setRemoteDescription
        );
        if (!isSessionStillOwned()) return;
        const fixedSdp = G3RtcWebRtcManager.fixAnswerSdp(answerSdp);
        if (!isSessionStillOwned()) return;
        const remoteDescResult = await awaitOwnedMediaValue(
            setRemoteDescription.call(pc, {
                type: "answer",
                sdp: fixedSdp,
            }),
            isSessionStillOwned,
            { fallbackNativePromise: true }
        );
        // close() (e.g. Disconnect) or a newer session ran meanwhile; don't
        // start polling or a connect timer for a connection that's gone.
        if (remoteDescResult.superseded || !isSessionStillOwned()) return;

        /** @type {HTMLVideoElement | null} */
        let videoEl = null;
        try {
            videoEl =
                this.videoPlayerElement ||
                /** @type {HTMLVideoElement | null} */ (
                    G3RtcWebRtcManager._getElementById("video_player", isSessionStillOwned)
                );
        } catch (error) {
            if (!isSessionStillOwned()) return;
            warnMediaQuietly("[WebRTC] Error looking up video_player:", error);
        }
        /** @type {MediaStream | null} */
        let remoteStream = null;
        if (videoEl && isSessionStillOwned()) {
            try {
                remoteStream = this.remoteStream;
            } catch (error) {
                if (!isSessionStillOwned()) return;
                warnMediaQuietly("[WebRTC] Error reading remoteStream:", error);
            }
        }
        if (!isSessionStillOwned()) return;
        if (videoEl && remoteStream) {
            try {
                // Not `src = ""`, which makes Firefox try to load the page as media.
                const removeAttribute = videoEl.removeAttribute;
                if (!isSessionStillOwned()) {
                    return;
                }
                if (typeof removeAttribute === "function") {
                    removeAttribute.call(videoEl, "src");
                }
            } catch (error) {
                if (!isSessionStillOwned()) return;
                warnMediaQuietly("[WebRTC] Error removing video src attribute:", error);
            }
            if (!isSessionStillOwned()) return;
            let attachedStream = false;
            try {
                videoEl.srcObject = remoteStream;
                attachedStream = true;
            } catch (error) {
                if (!isSessionStillOwned()) return;
                warnMediaQuietly("[WebRTC] Error setting video srcObject:", error);
            }
            if (!isSessionStillOwned()) return;
            if (attachedStream) {
                // Leave `muted` alone: Connect unmutes in its click (script.js),
                // and a resume renegotiates, so unmuting here would undo a mute
                // the user set from the player's controls.
                playVideoElement(
                    videoEl,
                    (err) => {
                        if (!isSessionStillOwned()) {
                            return;
                        }
                        warnMediaQuietly("[WebRTC] Auto-play warning on video_player:", err);
                        if (!isSessionStillOwned()) {
                            return;
                        }
                        if (mediaErrorName(err) === "NotAllowedError" && isSessionStillOwned()) {
                            invokeMediaCallbackIf(this, "onAutoplayBlocked", isSessionStillOwned);
                        }
                    },
                    isSessionStillOwned
                );
                // A synchronous videoEl.play() throw can invoke onAutoplayBlocked
                // synchronously, which may close() or replace this session.
                if (!isSessionStillOwned()) return;
            }
        }
        const stopOwnedStatsPolling = () => {
            const statsStartCount = g3RtcStatsStartCounts.get(this) || 0;
            const realStatsStopCount = readWebRtcRealTeardownCount(this, "stopStatsPolling");
            const isStatsStillOwned = () =>
                !pcSwapped &&
                isSessionOwned() &&
                (g3RtcStatsStartCounts.get(this) || 0) === statsStartCount &&
                readWebRtcRealTeardownCount(this, "stopStatsPolling") === realStatsStopCount;
            return runWebRtcTeardownMethod(this, "stopStatsPolling", {
                shouldRun: () => isStatsStillOwned() && isPcMatching() && isStatsStillOwned(),
            });
        };
        const clearOwnedConnectTimer = () => {
            const connectTimerArmCount = g3RtcConnectTimerArmCounts.get(this) || 0;
            const realConnectTimerClearCount = readWebRtcRealTeardownCount(this, "clearConnectTimer");
            const isConnectTimerStillOwned = () =>
                !pcSwapped &&
                isSessionOwned() &&
                (g3RtcConnectTimerArmCounts.get(this) || 0) === connectTimerArmCount &&
                readWebRtcRealTeardownCount(this, "clearConnectTimer") === realConnectTimerClearCount;
            return runWebRtcTeardownMethod(this, "clearConnectTimer", {
                shouldRun: () => isConnectTimerStillOwned() && isPcMatching() && isConnectTimerStillOwned(),
            });
        };
        let connectionState;
        try {
            connectionState = pc.connectionState ?? null;
        } catch (error) {
            if (!isSessionStillOwned()) return;
            warnMediaQuietly("[WebRTC] Error reading connectionState:", error);
            if (isSessionStillOwned()) {
                stopOwnedStatsPolling();
            }
            if (isSessionStillOwned()) {
                clearOwnedConnectTimer();
            }
            return;
        }
        if (!isSessionStillOwned()) return;
        if (connectionState === "failed" || connectionState === "closed") {
            stopOwnedStatsPolling();
            if (isSessionStillOwned()) {
                clearOwnedConnectTimer();
            }
            return;
        }
        // If no candidate pair works, the connection can sit in "connecting"
        // without ever reaching "failed", so give up after a timeout. Cleared
        // once connected (see onconnectionstatechange above), and skipped if
        // the connection already connected or ended during setRemoteDescription.
        clearOwnedConnectTimer();
        if (!isSessionStillOwned()) {
            return;
        }
        const statsStartCountBeforeStart = g3RtcStatsStartCounts.get(this) || 0;
        /** @type {unknown} */
        let startStatsPolling = null;
        try {
            startStatsPolling = this.startStatsPolling;
        } catch (error) {
            if (!isSessionStillOwned()) return;
            warnMediaQuietly("[WebRTC] Could not start stats polling:", error);
        }
        if (!isSessionStillOwned()) {
            return;
        }
        let statsPollingInvoked = false;
        try {
            if (typeof startStatsPolling === "function") {
                statsPollingInvoked = true;
                startStatsPolling.call(this);
            }
        } catch (error) {
            if (isSessionStillOwned()) {
                warnMediaQuietly("[WebRTC] Could not start stats polling:", error);
            }
        }

        const statsStartCountAfterStart = g3RtcStatsStartCounts.get(this) || 0;
        const statsStopCountAfterStart = g3RtcStatsStopCounts.get(this) || 0;
        const realStatsStopCountAfterStart = readWebRtcRealTeardownCount(this, "stopStatsPolling");
        const statsStartedByBuiltIn = statsStartCountAfterStart !== statsStartCountBeforeStart;
        const shouldStopOwnedStats = () => {
            if (
                !statsPollingInvoked ||
                (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
                (g3RtcInitiateCounts.get(this) || 0) !== initiateCount ||
                (g3RtcStatsStartCounts.get(this) || 0) !== statsStartCountAfterStart ||
                (g3RtcStatsStopCounts.get(this) || 0) !== statsStopCountAfterStart
            ) {
                return false;
            }
            if (!statsStartedByBuiltIn) return true;
            const owner = g3RtcStatsOwnerPcs.get(this);
            return !owner || !owner.hasPc || owner.pc === pc;
        };
        const canRunStopOwnedStats = () => {
            if (
                !statsPollingInvoked ||
                (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
                (g3RtcInitiateCounts.get(this) || 0) !== initiateCount ||
                (g3RtcStatsStartCounts.get(this) || 0) !== statsStartCountAfterStart ||
                readWebRtcRealTeardownCount(this, "stopStatsPolling") !== realStatsStopCountAfterStart
            ) {
                return false;
            }
            if (!statsStartedByBuiltIn) return true;
            const owner = g3RtcStatsOwnerPcs.get(this);
            return !owner || !owner.hasPc || owner.pc === pc;
        };

        try {
            if (!isSessionStillOwned()) {
                if (shouldStopOwnedStats()) {
                    runWebRtcTeardownMethod(this, "stopStatsPolling", { shouldRun: canRunStopOwnedStats });
                }
                return;
            }
            const clearCount = g3RtcConnectTimerClearCounts.get(this) || 0;
            const armCount = (g3RtcConnectTimerArmCounts.get(this) || 0) + 1;
            g3RtcConnectTimerArmCounts.set(this, armCount);
            if (connectionState !== "connected") {
                const hasConnected = this.hasConnected;
                if (!isSessionStillOwned()) {
                    if (shouldStopOwnedStats()) {
                        runWebRtcTeardownMethod(this, "stopStatsPolling", { shouldRun: canRunStopOwnedStats });
                    }
                    return;
                }
                if (
                    hasConnected ||
                    (g3RtcConnectTimerClearCounts.get(this) || 0) !== clearCount ||
                    (g3RtcConnectTimerArmCounts.get(this) || 0) !== armCount
                ) {
                    return;
                }
                /** @type {ReturnType<typeof setTimeout> | null} */
                let timer = null;
                let connectTimerAttempted = false;
                let connectTimerDisarmed = false;
                let connectTimerFired = false;
                /** @type {{ manager: G3RtcWebRtcManager, clearedTimers: Set<unknown> }} */
                const armRecord = { manager: this, clearedTimers: new Set() };
                activeG3RtcConnectTimerArms.push(armRecord);
                const pcStillMatches = () => isPcMatching();
                const isConnectTimerOwned = () =>
                    !connectTimerFired &&
                    !pcSwapped &&
                    (g3RtcCloseCounts.get(this) || 0) === closeCount &&
                    (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
                    (g3RtcConnectTimerClearCounts.get(this) || 0) === clearCount &&
                    (g3RtcConnectTimerArmCounts.get(this) || 0) === armCount;
                const isStillOwned = () => isConnectTimerOwned() && pcStillMatches() && isConnectTimerOwned();
                const rollbackConnectTimer = (targetTimer) => {
                    connectTimerDisarmed = true;
                    const closeBeforeRead = g3RtcCloseCounts.get(this) || 0;
                    const clearBeforeRead = g3RtcConnectTimerClearCounts.get(this) || 0;
                    const isTimerReplaced = () =>
                        (g3RtcInitiateCounts.get(this) || 0) !== initiateCount ||
                        (g3RtcConnectTimerArmCounts.get(this) || 0) !== armCount;
                    const isReadSuperseded = () =>
                        isTimerReplaced() ||
                        (g3RtcCloseCounts.get(this) || 0) !== closeBeforeRead ||
                        (g3RtcConnectTimerClearCounts.get(this) || 0) !== clearBeforeRead;
                    if (!isTimerReplaced()) {
                        const timerState = readOwnedFieldState(
                            () => /** @type {unknown} */ (this.connectTimer),
                            targetTimer
                        );
                        if (!isReadSuperseded()) {
                            let pcUnchangedOrEmpty = true;
                            if (timerState === "unreadable") {
                                try {
                                    const currentPc = this.pc;
                                    pcUnchangedOrEmpty = !currentPc || currentPc === pc;
                                } catch {
                                    pcUnchangedOrEmpty = true;
                                }
                            }
                            const alreadyCleared = armRecord.clearedTimers.has(targetTimer);
                            if (
                                !isReadSuperseded() &&
                                (timerState === "match" ||
                                    (timerState === "unreadable" && !alreadyCleared && pcUnchangedOrEmpty))
                            ) {
                                writeTeardownField(() => {
                                    this.connectTimer = null;
                                });
                            }
                        }
                    }
                    if (!connectTimerFired && !armRecord.clearedTimers.has(targetTimer)) {
                        clearTimeoutQuietly(targetTimer);
                    }
                };
                try {
                    /** @type {ReturnType<typeof setTimeout>} */
                    let armedTimer;
                    try {
                        armedTimer = setTimeout(() => {
                            const isTimerSuperseded = () =>
                                connectTimerDisarmed ||
                                isDataPcChanged() ||
                                (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
                                (g3RtcInitiateCounts.get(this) || 0) !== initiateCount ||
                                (g3RtcConnectTimerClearCounts.get(this) || 0) !== clearCount ||
                                (g3RtcConnectTimerArmCounts.get(this) || 0) !== armCount;
                            if (connectTimerDisarmed) {
                                return;
                            }
                            connectTimerFired = true;
                            if (isTimerSuperseded()) {
                                return;
                            }
                            let hasCurrentPc = false;
                            /** @type {RTCPeerConnection | null} */
                            let cachedCurrentPc = null;
                            if (connectTimerAttempted) {
                                clearOwnedMediaField(
                                    this,
                                    "connectTimer",
                                    timer,
                                    () => {
                                        try {
                                            cachedCurrentPc = this.pc;
                                            hasCurrentPc = true;
                                            return !cachedCurrentPc || cachedCurrentPc === pc;
                                        } catch {
                                            return true;
                                        }
                                    },
                                    () => !isTimerSuperseded()
                                );
                            }
                            if (isTimerSuperseded()) {
                                return;
                            }
                            let shouldFail;
                            try {
                                const pcMatchesBeforeChecks = !hasCurrentPc || cachedCurrentPc === pc;
                                if (!pcMatchesBeforeChecks) {
                                    pcSwapped = true;
                                }
                                shouldFail =
                                    pcMatchesBeforeChecks &&
                                    !isDataPcChanged() &&
                                    !this.hasConnected &&
                                    !isTimerSuperseded() &&
                                    !isDataPcChanged() &&
                                    readPeerConnectionState(pc) !== "connected" &&
                                    !isTimerSuperseded() &&
                                    !isDataPcChanged();
                                if (shouldFail) {
                                    const currentPc = hasCurrentPc ? cachedCurrentPc : this.pc;
                                    if (currentPc !== pc) {
                                        pcSwapped = true;
                                        shouldFail = false;
                                    } else if (isDataPcChanged()) {
                                        shouldFail = false;
                                    }
                                }
                            } catch (err) {
                                if (!isTimerSuperseded()) {
                                    warnMediaQuietly("[WebRTC] connect timeout check error:", err);
                                }
                                return;
                            }
                            if (!shouldFail || isTimerSuperseded()) {
                                return;
                            }
                            /** @type {PropertyDescriptor | null} */
                            let pcDescBeforeWarn = null;
                            try {
                                pcDescBeforeWarn = Object.getOwnPropertyDescriptor(this, "pc") || null;
                            } catch {
                                pcSwapped = true;
                                return;
                            }
                            warnMediaQuietly("[WebRTC] Not connected after", WEBRTC_CONNECT_TIMEOUT_MS, "ms");
                            const isTimeoutStillOwned = () => {
                                if (isTimerSuperseded()) {
                                    return false;
                                }
                                try {
                                    const desc = Object.getOwnPropertyDescriptor(this, "pc");
                                    if (desc && "value" in desc) {
                                        if (desc.value !== pc) {
                                            pcSwapped = true;
                                            return false;
                                        }
                                        return !isTimerSuperseded();
                                    }
                                    if (
                                        desc &&
                                        pcDescBeforeWarn &&
                                        typeof desc.get === "function" &&
                                        desc.get === pcDescBeforeWarn.get
                                    ) {
                                        return !isTimerSuperseded();
                                    }
                                    if (desc && typeof desc.get !== "function") {
                                        pcSwapped = true;
                                        return false;
                                    }
                                    if (!desc && pcHadOwnData) {
                                        pcSwapped = true;
                                        return false;
                                    }
                                } catch {
                                    pcSwapped = true;
                                    return false;
                                }
                                return isPcMatching() && !isTimerSuperseded();
                            };
                            runWebRtcTeardownMethod(this, "_failConnection", {
                                warnLabel: "[WebRTC] connect timeout failure handler error:",
                                shouldRun: isTimeoutStillOwned,
                            });
                        }, WEBRTC_CONNECT_TIMEOUT_MS);
                    } catch (error) {
                        connectTimerDisarmed = true;
                        throw error;
                    }
                    if (!isStillOwned()) {
                        connectTimerDisarmed = true;
                        if (!connectTimerFired && !armRecord.clearedTimers.has(armedTimer)) {
                            clearTimeoutQuietly(armedTimer);
                        }
                        if (shouldStopOwnedStats() && !pcStillMatches() && shouldStopOwnedStats()) {
                            runWebRtcTeardownMethod(this, "stopStatsPolling", { shouldRun: canRunStopOwnedStats });
                        }
                        return;
                    }
                    timer = armedTimer;
                    try {
                        connectTimerAttempted = true;
                        this.connectTimer = timer;
                    } catch (error) {
                        rollbackConnectTimer(timer);
                        throw error;
                    }
                    if (!isStillOwned()) {
                        rollbackConnectTimer(timer);
                        if (shouldStopOwnedStats() && !pcStillMatches() && shouldStopOwnedStats()) {
                            runWebRtcTeardownMethod(this, "stopStatsPolling", { shouldRun: canRunStopOwnedStats });
                        }
                    }
                } finally {
                    const idx = activeG3RtcConnectTimerArms.lastIndexOf(armRecord);
                    if (idx !== -1) activeG3RtcConnectTimerArms.splice(idx, 1);
                }
            }
        } catch (error) {
            if (shouldStopOwnedStats()) {
                runWebRtcTeardownMethod(this, "stopStatsPolling", { shouldRun: canRunStopOwnedStats });
            }
            throw error;
        }
    }

    /** @param {string | null} [deviceId] - The microphone to use; null for the default. */
    async startMicrophone(deviceId = null) {
        const micStartCountBeforeEntry = g3RtcMicStartCounts.get(this) || 0;
        const micStopCountBeforeEntry = g3RtcMicStopCounts.get(this) || 0;
        const realMicStopCountBeforeEntry = readWebRtcRealTeardownCount(this, "stopMicrophone");
        const fullCloseCountBeforeEntry = g3RtcFullCloseCounts.get(this) || 0;
        let entryStopSuperseded = false;
        runWebRtcTeardownMethod(this, "stopMicrophone", {
            shouldRun: () =>
                (g3RtcMicStartCounts.get(this) || 0) === micStartCountBeforeEntry &&
                readWebRtcRealTeardownCount(this, "stopMicrophone") === realMicStopCountBeforeEntry &&
                (g3RtcFullCloseCounts.get(this) || 0) === fullCloseCountBeforeEntry,
            onSuperseded: () => {
                entryStopSuperseded = true;
            },
        });
        const stopCount = g3RtcMicStopCounts.get(this) || 0;
        const micStartCountAfterEntry = g3RtcMicStartCounts.get(this) || 0;
        const fullCloseCountAfterEntry = g3RtcFullCloseCounts.get(this) || 0;
        if (
            entryStopSuperseded ||
            micStartCountAfterEntry !== micStartCountBeforeEntry ||
            fullCloseCountAfterEntry !== fullCloseCountBeforeEntry ||
            stopCount > micStopCountBeforeEntry + 1
        ) {
            return;
        }
        const micStartCount = micStartCountAfterEntry + 1;
        g3RtcMicStartCounts.set(this, micStartCount);
        const isStopped = () =>
            (g3RtcMicStopCounts.get(this) || 0) !== stopCount ||
            (g3RtcFullCloseCounts.get(this) || 0) !== fullCloseCountAfterEntry;
        const isNewerStart = () => (g3RtcMicStartCounts.get(this) || 0) !== micStartCount;
        const generation = this.micGeneration;
        if (isStopped() || isNewerStart()) {
            return;
        }
        const micGenerationHadOwnData = hasOwnDataProperty(this, "micGeneration");
        let supersededByMicGeneration = false;
        const isDataMicGenerationChanged = () => {
            if (
                !supersededByMicGeneration &&
                isOwnDataFieldChanged(this, "micGeneration", generation, micGenerationHadOwnData)
            ) {
                supersededByMicGeneration = true;
            }
            return supersededByMicGeneration;
        };
        const prevMicStartToken = readTeardownField(() => this._micStartToken);
        if (isStopped() || isNewerStart() || isDataMicGenerationChanged()) {
            return;
        }
        const micStartToken = nextMediaGenerationValue(prevMicStartToken, micStartCount);
        let micStartTokenStored = false;
        let micStartTokenHadOwnData = false;
        try {
            this._micStartToken = micStartToken;
            micStartTokenStored = true;
            micStartTokenHadOwnData = hasOwnDataProperty(this, "_micStartToken");
        } catch {
            // Best effort; fallback ownership checks still guard micStream.
        }
        let supersededByNewerStart = false;
        const isSupersededByNewerStart = () => {
            if (supersededByNewerStart) return true;
            if (isNewerStart()) {
                supersededByNewerStart = true;
                return true;
            }
            if (!micStartTokenStored) return false;
            if (isOwnDataFieldChanged(this, "_micStartToken", micStartToken, micStartTokenHadOwnData)) {
                supersededByNewerStart = true;
                return true;
            }
            try {
                if (this._micStartToken !== micStartToken || isNewerStart()) {
                    supersededByNewerStart = true;
                    return true;
                }
            } catch {
                if (isNewerStart()) {
                    supersededByNewerStart = true;
                    return true;
                }
            }
            return false;
        };
        const isSupersededOrGenerationChanged = () => {
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) return true;
            try {
                if (!isSameMediaGeneration(generation, this.micGeneration)) {
                    supersededByMicGeneration = true;
                    return true;
                }
            } catch {
                // Treat unreadable generation as still current so the error surfaces.
            }
            return isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart();
        };
        if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
            return;
        }
        const audioConstraints = {
            channelCount: 1,
            sampleRate: 16000,
        };
        if (deviceId) {
            audioConstraints.deviceId = { exact: deviceId };
        }
        let stream;
        let streamPromise;
        try {
            const nav = navigator;
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                return;
            }
            const mediaDevices = nav.mediaDevices;
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                return;
            }
            const getUserMedia = mediaDevices.getUserMedia;
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                return;
            }
            streamPromise = getUserMedia.call(mediaDevices, {
                audio: audioConstraints,
            });
            const streamResult = await awaitOwnedMediaValue(
                streamPromise,
                () => !isStopped() && !isDataMicGenerationChanged() && !isSupersededByNewerStart(),
                {
                    fallbackNativePromise: true,
                    observeSuperseded: isSupersededOrGenerationChanged,
                    onSupersededValue: (lateStream) => {
                        stopStreamTracks(
                            /** @type {MediaStream | null | undefined} */ (lateStream),
                            "microphone",
                            () => false
                        );
                    },
                }
            );
            if (streamResult.superseded) {
                return;
            }
            stream = /** @type {MediaStream} */ (streamResult.value);
        } catch (error) {
            const hasStreamPromise =
                Boolean(streamPromise) && (typeof streamPromise === "object" || typeof streamPromise === "function");
            let superseded = hasStreamPromise
                ? isSupersededOrGenerationChanged()
                : isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart();
            suppressNativePromiseRejection(streamPromise, isSupersededOrGenerationChanged);
            // Superseded while the prompt was open (see below); reporting the
            // refusal would make the caller turn off the newer mic.
            if (!superseded) {
                superseded = isSupersededOrGenerationChanged();
            }
            if (superseded || isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) return;
            throw error;
        }
        /** @type {{ manager: G3RtcWebRtcManager, stoppedStreams: Set<unknown> }} */
        const micStartRecord = { manager: this, stoppedStreams: new Set() };
        activeG3RtcMicStarts.push(micStartRecord);
        /** @param {(() => boolean) | null} [isStillOwned] */
        const stopStreamOnce = (
            isStillOwned = () => !isStopped() && !isDataMicGenerationChanged() && !isSupersededByNewerStart()
        ) => {
            if (micStartRecord.stoppedStreams.has(stream)) return;
            micStartRecord.stoppedStreams.add(stream);
            stopStreamTracks(stream, "microphone", isStillOwned);
        };
        try {
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                stopStreamOnce(() => false);
                return;
            }
            let generationAfterMic;
            try {
                generationAfterMic = this.micGeneration;
            } catch (error) {
                const superseded = isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart();
                stopStreamOnce();
                if (superseded) return;
                throw error;
            }
            if (
                isStopped() ||
                isDataMicGenerationChanged() ||
                isSupersededByNewerStart() ||
                !isSameMediaGeneration(generation, generationAfterMic)
            ) {
                supersededByMicGeneration = true;
                // stopMicrophone() (mic off, Disconnect) or a newer start ran
                // while the permission prompt was open; don't send this one.
                stopStreamOnce(() => false);
                return;
            }
            // A track that ended before we attach won't fire "ended"; stop all
            // tracks on the stream and report it like a later unplug instead of
            // keeping or sending it.
            let audioTracks;
            let endedBeforeAttach = false;
            try {
                audioTracks = readStreamTracks(stream, "getAudioTracks");
                if (!isStopped() && !isDataMicGenerationChanged() && !isSupersededByNewerStart()) {
                    for (const track of audioTracks) {
                        if (readTrackReadyState(track) === "ended") {
                            endedBeforeAttach = true;
                            break;
                        }
                        if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                            break;
                        }
                    }
                }
            } catch (error) {
                const superseded = isSupersededOrGenerationChanged();
                stopStreamOnce();
                if (superseded) return;
                throw error;
            }
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                stopStreamOnce(() => false);
                return;
            }
            const isMicStillActive = () => !isSupersededOrGenerationChanged();
            if (endedBeforeAttach) {
                if (!isMicStillActive()) {
                    stopStreamOnce(() => false);
                    return;
                }
                stopStreamOnce(isMicStillActive);
                invokeMediaCallbackIf(this, "onMicrophoneEnded", isMicStillActive);
                return;
            }
            /** @type {MediaStreamTrack | null} */
            let audioTrack = null;
            let micStreamAttempted = false;
            try {
                micStreamAttempted = true;
                this.micStream = stream;
                if (!isStopped() && !isDataMicGenerationChanged() && !isSupersededByNewerStart()) {
                    onTrackEnded(audioTracks, () => {
                        const isMicStreamOwned = () =>
                            isMicStillActive() &&
                            readTeardownField(() => this.micStream) === stream &&
                            isMicStillActive();
                        if (isMicStreamOwned()) {
                            invokeMediaCallbackIf(this, "onMicrophoneEnded", isMicStreamOwned);
                        }
                    });
                    audioTrack = audioTracks[0] || null;
                }
            } catch (error) {
                const superseded = isSupersededOrGenerationChanged();
                if (micStreamAttempted && !isSupersededByNewerStart()) {
                    clearOwnedMediaField(
                        this,
                        "micStream",
                        stream,
                        () => !isStopped() && !isSupersededByNewerStart(),
                        () => !isSupersededByNewerStart()
                    );
                }
                stopStreamOnce();
                if (superseded) return;
                throw error;
            }
            /**
             * Releases this start's stream if micGeneration changed without
             * stopMicrophone() clearing it (e.g. a direct micGeneration bump).
             * @returns {boolean} True when this call owned and cleared `this.micStream`
             *     (or cleared an unreadable slot not superseded by a newer start).
             */
            const releaseIfStillOwned = () => {
                if (isSupersededByNewerStart()) {
                    return false;
                }
                if (clearOwnedMediaField(this, "micStream", stream, null, () => !isSupersededByNewerStart())) {
                    stopStreamOnce();
                    return true;
                }
                return false;
            };
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                releaseIfStillOwned();
                stopStreamOnce();
                return;
            }
            let currentGeneration;
            try {
                currentGeneration = this.micGeneration;
            } catch (error) {
                const superseded = isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart();
                if (!isSupersededByNewerStart()) {
                    clearOwnedMediaField(
                        this,
                        "micStream",
                        stream,
                        () => !isStopped() && !isSupersededByNewerStart(),
                        () => !isSupersededByNewerStart()
                    );
                }
                stopStreamOnce();
                if (superseded) return;
                throw error;
            }
            if (
                isStopped() ||
                isDataMicGenerationChanged() ||
                isSupersededByNewerStart() ||
                !isSameMediaGeneration(generation, currentGeneration)
            ) {
                supersededByMicGeneration = true;
                releaseIfStillOwned();
                stopStreamOnce();
                return;
            }
            let currentMicStream;
            try {
                currentMicStream = this.micStream;
            } catch (error) {
                const superseded = isSupersededOrGenerationChanged();
                if (!isStopped() && !isSupersededByNewerStart()) {
                    writeTeardownField(() => {
                        this.micStream = null;
                    });
                }
                stopStreamOnce();
                if (superseded) return;
                throw error;
            }
            if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                releaseIfStillOwned();
                stopStreamOnce();
                return;
            }
            if (currentMicStream !== stream) {
                stopStreamOnce();
                return;
            }
            if (audioTrack) {
                /** @type {RTCRtpSender | null} */
                let audioSender;
                let closeCountBeforeSender = 0;
                let initiateCountBeforeSender = 0;
                let replaceSuperseded = false;
                try {
                    closeCountBeforeSender = g3RtcCloseCounts.get(this) || 0;
                    initiateCountBeforeSender = g3RtcInitiateCounts.get(this) || 0;
                    audioSender = this.audioSender;
                    if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                        releaseIfStillOwned();
                        stopStreamOnce();
                        return;
                    }
                    if (
                        (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                        (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender
                    ) {
                        return;
                    }
                    if (audioSender) {
                        const preReplaceGeneration = this.micGeneration;
                        if (
                            isStopped() ||
                            isDataMicGenerationChanged() ||
                            isSupersededByNewerStart() ||
                            !isSameMediaGeneration(generation, preReplaceGeneration)
                        ) {
                            supersededByMicGeneration = true;
                            releaseIfStillOwned();
                            stopStreamOnce();
                            return;
                        }
                        if (
                            (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                            (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender
                        ) {
                            return;
                        }
                        const replaceTrack = this._replaceTrack;
                        if (isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                            releaseIfStillOwned();
                            stopStreamOnce();
                            return;
                        }
                        if (
                            (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                            (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender
                        ) {
                            return;
                        }
                        const isReplaceOwned = () =>
                            !isStopped() &&
                            !isDataMicGenerationChanged() &&
                            !isSupersededByNewerStart() &&
                            (g3RtcCloseCounts.get(this) || 0) === closeCountBeforeSender &&
                            (g3RtcInitiateCounts.get(this) || 0) === initiateCountBeforeSender;
                        const replaceResult = await awaitOwnedMediaValue(
                            replaceTrack.call(
                                this,
                                audioSender,
                                audioTrack,
                                () => isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()
                            ),
                            isReplaceOwned,
                            {
                                fallbackNativePromise: true,
                                observeSuperseded: isSupersededOrGenerationChanged,
                            }
                        );
                        replaceSuperseded = Boolean(replaceResult.superseded);
                    }
                } catch (error) {
                    const isSenderDropped = () =>
                        (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                        (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender;
                    let superseded = isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart();
                    if (!superseded) {
                        try {
                            superseded = !isSameMediaGeneration(generation, this.micGeneration);
                        } catch {
                            // Treat unreadable generation as still current so the error surfaces.
                        }
                        if (superseded) {
                            supersededByMicGeneration = true;
                        }
                    }
                    if (
                        !superseded &&
                        !isStopped() &&
                        !isDataMicGenerationChanged() &&
                        !isSupersededByNewerStart() &&
                        isSenderDropped()
                    ) {
                        return;
                    }
                    if (!isSupersededByNewerStart()) {
                        clearOwnedMediaField(this, "micStream", stream, null, () => !isSupersededByNewerStart());
                    }
                    stopStreamOnce();
                    if (superseded || isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) return;
                    throw error;
                }
                if (audioSender) {
                    const hasSameAudioSenderCounts = () =>
                        (g3RtcMicStartCounts.get(this) || 0) === micStartCount &&
                        (g3RtcCloseCounts.get(this) || 0) === closeCountBeforeSender &&
                        (g3RtcInitiateCounts.get(this) || 0) === initiateCountBeforeSender;
                    if (
                        !isStopped() &&
                        !isDataMicGenerationChanged() &&
                        !isSupersededByNewerStart() &&
                        !hasSameAudioSenderCounts()
                    ) {
                        return;
                    }
                    const isAudioSenderStillOwned = () =>
                        hasSameAudioSenderCounts() &&
                        !isSupersededByNewerStart() &&
                        hasSameAudioSenderCounts();
                    const clearOwnedAudioSender = () => {
                        if (
                            !releaseIfStillOwned() ||
                            !isAudioSenderStillOwned() ||
                            readTeardownField(() => this.audioSender) !== audioSender ||
                            !isAudioSenderStillOwned()
                        ) {
                            return;
                        }
                        runWebRtcTeardownMethod(this, "_clearSenderTrack", {
                            args: [audioSender],
                            shouldRun: isAudioSenderStillOwned,
                        });
                    };
                    if (replaceSuperseded || isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart()) {
                        clearOwnedAudioSender();
                        stopStreamOnce();
                        return;
                    }
                    let postReplaceGeneration;
                    try {
                        postReplaceGeneration = this.micGeneration;
                    } catch (error) {
                        const superseded = isStopped() || isDataMicGenerationChanged() || isSupersededByNewerStart();
                        clearOwnedAudioSender();
                        stopStreamOnce();
                        if (superseded) {
                            return;
                        }
                        throw error;
                    }
                    if (
                        isStopped() ||
                        isDataMicGenerationChanged() ||
                        isSupersededByNewerStart() ||
                        !isSameMediaGeneration(generation, postReplaceGeneration)
                    ) {
                        supersededByMicGeneration = true;
                        clearOwnedAudioSender();
                        stopStreamOnce();
                        return;
                    }
                }
            }
        } finally {
            const idx = activeG3RtcMicStarts.indexOf(micStartRecord);
            if (idx !== -1) {
                activeG3RtcMicStarts.splice(idx, 1);
            }
        }
    }

    /**
     * Replaces a sender's track, stopping early if close() drops the senders.
     * Firefox never settles a replaceTrack() that is pending when pc.close()
     * runs (e.g. a resume renegotiating), which would leave callers like
     * "Start speaking", Camera, or Screen share waiting for good. The next
     * connection sends micStream / videoTrack anyway.
     * @param {RTCRtpSender} sender
     * @param {MediaStreamTrack | null} track
     * @param {(() => boolean) | null} [shouldAbort]
     */
    async _replaceTrack(sender, track, shouldAbort = null) {
        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        let markDropped = () => {};
        let isDropped = false;
        const dropped = new Promise((resolve) => {
            markDropped = () => {
                isDropped = true;
                resolve(undefined);
            };
        });
        const isClosed = () =>
            isDropped ||
            (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCount;
        let aborted = false;
        const isAborted = () => {
            if (aborted) return true;
            if (isClosed()) {
                aborted = true;
                return true;
            }
            if (typeof shouldAbort === "function") {
                try {
                    if (shouldAbort()) {
                        aborted = true;
                        return true;
                    }
                } catch {
                    aborted = true;
                    return true;
                }
            }
            return false;
        };
        /** @type {Set<() => void> | null} */
        let registeredSendersDropped = null;
        try {
            const onSendersDropped = this.onSendersDropped;
            if (isAborted()) {
                return;
            }
            const add = onSendersDropped ? onSendersDropped.add : null;
            if (isAborted()) {
                return;
            }
            if (typeof add === "function") {
                registeredSendersDropped = onSendersDropped;
                add.call(onSendersDropped, markDropped);
            }
        } catch (error) {
            if (!isAborted()) {
                warnMediaQuietly("[WebRTC] Error registering sender-dropped listener:", error);
            }
        }
        try {
            if (isAborted()) {
                return;
            }
            const replaceTrack = sender.replaceTrack;
            if (isAborted()) {
                return;
            }
            const pending = replaceTrack.call(sender, track);
            if (isAborted()) {
                suppressNativePromiseRejection(pending);
                return;
            }
            const ownedPending = awaitOwnedMediaValue(pending, () => !isAborted(), {
                fallbackNativePromise: true,
            });
            suppressNativePromiseRejection(ownedPending);
            if (isAborted()) {
                return;
            }
            await Promise.race([dropped, ownedPending]);
        } catch (error) {
            if (isAborted()) {
                return;
            }
            throw error;
        } finally {
            if (registeredSendersDropped) {
                try {
                    const remove = registeredSendersDropped.delete;
                    if (typeof remove === "function") {
                        remove.call(registeredSendersDropped, markDropped);
                    }
                } catch (error) {
                    if (!isAborted()) {
                        warnMediaQuietly("[WebRTC] Error removing sender-dropped listener:", error);
                    }
                }
            }
        }
    }

    /**
     * Best-effort cap on a video sender's outbound frame rate via
     * `RTCRtpSender.setParameters()`. Tolerates mock senders without
     * `getParameters`/`setParameters`, rejected promises, and mid-flight
     * `close()`/`detachVideoStream()` without breaking video attachment.
     * @param {RTCRtpSender | null} sender
     * @param {number} [maxFramerate]
     * @param {(() => boolean) | null} [shouldAbort]
     */
    async _applyVideoSenderMaxFramerate(
        sender,
        maxFramerate = WEBRTC_MAX_VIDEO_FRAMERATE,
        shouldAbort = null
    ) {
        if (!sender) return;
        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        let isDropped = false;
        /** @type {() => void} */
        let markDropped = () => {};
        const dropped = new Promise((resolve) => {
            markDropped = () => {
                isDropped = true;
                resolve(undefined);
            };
        });
        const isClosed = () =>
            isDropped ||
            (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCount;
        let aborted = false;
        const isAborted = () => {
            if (aborted) return true;
            if (isClosed()) {
                aborted = true;
                return true;
            }
            if (typeof shouldAbort === "function") {
                try {
                    if (shouldAbort()) {
                        aborted = true;
                        return true;
                    }
                } catch {
                    aborted = true;
                    return true;
                }
            }
            return false;
        };
        if (isAborted()) return;
        let getParameters;
        let setParameters;
        try {
            getParameters = sender.getParameters;
            if (isAborted() || typeof getParameters !== "function") return;
            setParameters = sender.setParameters;
            if (isAborted() || typeof setParameters !== "function") return;
        } catch {
            return;
        }
        /** @type {RTCRtpSendParameters} */
        let params;
        try {
            params = getParameters.call(sender);
        } catch {
            return;
        }
        if (isAborted() || !params || typeof params !== "object") return;
        try {
            const encodings = params.encodings;
            if (isAborted()) return;
            if (!Array.isArray(encodings)) {
                params.encodings = [{ maxFramerate }];
            } else {
                let updatedAny = false;
                const length = encodings.length;
                if (isAborted() || !Number.isFinite(length) || length < 0) return;
                if (length > 0) {
                    for (const encoding of encodings) {
                        if (isAborted()) return;
                        if (encoding && typeof encoding === "object") {
                            encoding.maxFramerate = maxFramerate;
                            updatedAny = true;
                            if (isAborted()) return;
                        }
                    }
                    if (isAborted()) return;
                }
                if (!updatedAny) {
                    params.encodings = [{ maxFramerate }];
                }
            }
        } catch {
            return;
        }
        if (isAborted()) return;
        /** @type {Set<() => void> | null} */
        let registeredSendersDropped = null;
        try {
            const onSendersDropped = this.onSendersDropped;
            if (isAborted()) return;
            const add = onSendersDropped ? onSendersDropped.add : null;
            if (isAborted()) return;
            if (typeof add === "function") {
                registeredSendersDropped = onSendersDropped;
                add.call(onSendersDropped, markDropped);
            }
        } catch {
            // Best effort; proceed without sender-dropped listener if unavailable.
        }
        try {
            if (isAborted()) return;
            const pending = setParameters.call(sender, params);
            if (isAborted()) {
                suppressNativePromiseRejection(pending);
                return;
            }
            const ownedPending = awaitOwnedMediaValue(pending, () => !isAborted(), {
                fallbackNativePromise: true,
            });
            suppressNativePromiseRejection(ownedPending);
            if (isAborted()) {
                return;
            }
            await Promise.race([dropped, ownedPending]);
        } catch {
            // Best effort; never break video streaming if a browser rejects maxFramerate.
        } finally {
            if (registeredSendersDropped) {
                try {
                    const remove = registeredSendersDropped.delete;
                    if (typeof remove === "function") {
                        remove.call(registeredSendersDropped, markDropped);
                    }
                } catch {
                    // Best effort cleanup.
                }
            }
        }
    }

    /**
     * Clears a sender's track best-effort without letting a synchronous throw
     * or non-Promise return abort stopMicrophone(), detachVideoStream(), or close().
     * @param {RTCRtpSender | null} sender
     */
    _clearSenderTrack(sender) {
        const trackSelf = isWeakKey(this);
        const clearCount = trackSelf ? (g3RtcClearSenderTrackCounts.get(this) || 0) + 1 : 0;
        if (trackSelf) {
            g3RtcClearSenderTrackCounts.set(this, clearCount);
        }
        const closeCount = trackSelf ? g3RtcCloseCounts.get(this) || 0 : 0;
        const initiateCount = trackSelf ? g3RtcInitiateCounts.get(this) || 0 : 0;
        const micStartCount = trackSelf ? g3RtcMicStartCounts.get(this) || 0 : 0;
        const micStopCount = trackSelf ? g3RtcMicStopCounts.get(this) || 0 : 0;
        const videoAttachCount = trackSelf ? g3RtcVideoAttachCounts.get(this) || 0 : 0;
        const videoDetachCount = trackSelf ? g3RtcVideoDetachCounts.get(this) || 0 : 0;
        const isDataMicGenerationChanged = trackSelf ? createOwnDataChangeChecker(this, "micGeneration") : () => false;
        const isDataVideoGenerationChanged = trackSelf
            ? createOwnDataChangeChecker(this, "videoGeneration")
            : () => false;
        let supersededByGeneration = false;
        const isGenerationSuperseded = () => {
            if (isDataMicGenerationChanged() || isDataVideoGenerationChanged()) {
                supersededByGeneration = true;
            }
            return supersededByGeneration;
        };
        const isStillOwned = () =>
            !trackSelf ||
            (!isGenerationSuperseded() &&
                (g3RtcClearSenderTrackCounts.get(this) || 0) === clearCount &&
                (g3RtcCloseCounts.get(this) || 0) === closeCount &&
                (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
                (g3RtcMicStartCounts.get(this) || 0) === micStartCount &&
                (g3RtcMicStopCounts.get(this) || 0) === micStopCount &&
                (g3RtcVideoAttachCounts.get(this) || 0) === videoAttachCount &&
                (g3RtcVideoDetachCounts.get(this) || 0) === videoDetachCount);
        if (!sender) return;
        let result;
        try {
            const replaceTrack = sender.replaceTrack;
            if (!isStillOwned() || typeof replaceTrack !== "function") return;
            result = replaceTrack.call(sender, null);
        } catch {
            // Clearing is best effort; the sender is detached or dropped either way.
        }
        suppressPromiseRejection(result, isStillOwned);
    }

    stopMicrophone() {
        const stopCount = (g3RtcMicStopCounts.get(this) || 0) + 1;
        g3RtcMicStopCounts.set(this, stopCount);
        const startCount = g3RtcMicStartCounts.get(this) || 0;
        let isDataMicGenerationChanged = createOwnDataChangeChecker(this, "micGeneration");
        let supersededByMicGeneration = false;
        const isMicGenerationSuperseded = () => {
            if (isDataMicGenerationChanged()) {
                supersededByMicGeneration = true;
            }
            return supersededByMicGeneration;
        };
        const isSuperseded = () =>
            (g3RtcMicStopCounts.get(this) || 0) !== stopCount ||
            (g3RtcMicStartCounts.get(this) || 0) !== startCount ||
            isMicGenerationSuperseded();
        bumpMediaGeneration(this, "micGeneration", () => !isSuperseded());
        isDataMicGenerationChanged = createOwnDataChangeChecker(this, "micGeneration");
        if (isSuperseded()) return;
        /** @type {MediaStream | null} */
        let micStream = null;
        const readMicStream = readTeardownField(() => this.micStream);
        if (!isSuperseded()) {
            micStream = readMicStream;
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.micStream = null;
            });
        }
        if (micStream) {
            for (const start of activeG3RtcMicStarts) {
                if (start.manager === this) {
                    start.stoppedStreams.add(micStream);
                }
            }
            stopStreamTracks(micStream, "microphone", () => !isSuperseded());
        }
        if (isSuperseded()) return;
        const closeCountAtClear = g3RtcCloseCounts.get(this) || 0;
        const initiateCountAtClear = g3RtcInitiateCounts.get(this) || 0;
        const isSenderClearOwned = () =>
            !isSuperseded() &&
            (g3RtcCloseCounts.get(this) || 0) === closeCountAtClear &&
            (g3RtcInitiateCounts.get(this) || 0) === initiateCountAtClear;
        const audioSender = readTeardownField(() => this.audioSender);
        if (!isSenderClearOwned()) return;
        runWebRtcTeardownMethod(this, "_clearSenderTrack", {
            args: [audioSender],
            shouldRun: isSenderClearOwned,
        });
    }

    async attachVideoStream(stream) {
        if (!stream) return;
        const initialDetachCount = g3RtcVideoDetachCounts.get(this) || 0;
        const initialAttachCount = g3RtcVideoAttachCounts.get(this) || 0;
        const initialFullCloseCount = g3RtcFullCloseCounts.get(this) || 0;
        const isInitialDataVideoGenerationChanged = createOwnDataChangeChecker(this, "videoGeneration");
        const isSupersededBeforeAttach = () =>
            (g3RtcVideoDetachCounts.get(this) || 0) !== initialDetachCount ||
            (g3RtcVideoAttachCounts.get(this) || 0) !== initialAttachCount ||
            (g3RtcFullCloseCounts.get(this) || 0) !== initialFullCloseCount ||
            isInitialDataVideoGenerationChanged();
        let videoTracks;
        try {
            videoTracks = readStreamTracks(stream, "getVideoTracks");
        } catch (error) {
            if (isSupersededBeforeAttach()) {
                return;
            }
            throw error;
        }
        if (isSupersededBeforeAttach()) {
            return;
        }
        const track = videoTracks[0] || null;
        const detachCount = initialDetachCount;
        const fullCloseCount = initialFullCloseCount;
        const attachCount = initialAttachCount + 1;
        g3RtcVideoAttachCounts.set(this, attachCount);
        const isDetached = () =>
            (g3RtcVideoDetachCounts.get(this) || 0) !== detachCount ||
            (g3RtcFullCloseCounts.get(this) || 0) !== fullCloseCount;
        const isNewerAttach = () => (g3RtcVideoAttachCounts.get(this) || 0) !== attachCount;
        const generation = claimMediaGeneration(this, "videoGeneration", () => !isDetached() && !isNewerAttach());
        if (isDetached() || isNewerAttach()) {
            return;
        }
        const videoGenerationHadOwnData = hasOwnDataProperty(this, "videoGeneration");
        let supersededByVideoGeneration = false;
        const isDataVideoGenerationChanged = () => {
            if (
                !supersededByVideoGeneration &&
                isOwnDataFieldChanged(this, "videoGeneration", generation, videoGenerationHadOwnData)
            ) {
                supersededByVideoGeneration = true;
            }
            return supersededByVideoGeneration;
        };
        const prevAttachToken = readTeardownField(() => this._videoAttachToken);
        if (isDetached() || isNewerAttach() || isDataVideoGenerationChanged()) {
            return;
        }
        const attachToken = nextMediaGenerationValue(prevAttachToken, attachCount);
        let attachTokenStored = false;
        let attachTokenHadOwnData = false;
        try {
            this._videoAttachToken = attachToken;
            attachTokenStored = true;
            attachTokenHadOwnData = hasOwnDataProperty(this, "_videoAttachToken");
        } catch {
            // Best effort; fallback ownership checks still guard videoTrack.
        }
        let supersededByNewerAttach = false;
        const isSupersededByNewerAttach = () => {
            if (supersededByNewerAttach) return true;
            if (isNewerAttach()) {
                supersededByNewerAttach = true;
                return true;
            }
            if (!attachTokenStored) return false;
            if (isOwnDataFieldChanged(this, "_videoAttachToken", attachToken, attachTokenHadOwnData)) {
                supersededByNewerAttach = true;
                return true;
            }
            try {
                if (this._videoAttachToken !== attachToken || isNewerAttach()) {
                    supersededByNewerAttach = true;
                    return true;
                }
            } catch {
                if (isNewerAttach()) {
                    supersededByNewerAttach = true;
                    return true;
                }
            }
            return false;
        };
        const isSupersededOrGenerationChanged = () => {
            if (isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) return true;
            try {
                if (!isSameMediaGeneration(generation, this.videoGeneration)) {
                    supersededByVideoGeneration = true;
                    return true;
                }
            } catch {
                // Treat unreadable generation as still current so the error surfaces.
            }
            return isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach();
        };
        if (isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
            return;
        }
        // Remembered so a renegotiated session (resumption) keeps sending it.
        try {
            this.videoTrack = track;
        } catch (error) {
            const superseded = isSupersededOrGenerationChanged();
            if (track && !isSupersededByNewerAttach()) {
                clearOwnedMediaField(
                    this,
                    "videoTrack",
                    track,
                    () => !isDetached() && !isSupersededByNewerAttach(),
                    () => !isSupersededByNewerAttach()
                );
            }
            if (superseded) return;
            throw error;
        }
        /**
         * Clears this call's track if videoGeneration changed without
         * detachVideoStream() or a newer attachVideoStream() taking over
         * (e.g. a direct videoGeneration bump).
         * @returns {boolean} True when this call owned and cleared `this.videoTrack`
         *     (or cleared an unreadable slot not superseded by a newer attach).
         */
        const releaseIfStillOwned = () => {
            if (!track) return false;
            if (isSupersededByNewerAttach()) {
                return false;
            }
            return clearOwnedMediaField(this, "videoTrack", track, null, () => !isSupersededByNewerAttach());
        };
        if (isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
            releaseIfStillOwned();
            return;
        }
        let currentGeneration;
        try {
            currentGeneration = this.videoGeneration;
        } catch (error) {
            const superseded = isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach();
            releaseIfStillOwned();
            if (superseded) return;
            throw error;
        }
        if (
            isDetached() ||
            isDataVideoGenerationChanged() ||
            isSupersededByNewerAttach() ||
            !isSameMediaGeneration(generation, currentGeneration)
        ) {
            supersededByVideoGeneration = true;
            releaseIfStillOwned();
            return;
        }
        let currentVideoTrack;
        try {
            currentVideoTrack = this.videoTrack;
        } catch (error) {
            const superseded = isSupersededOrGenerationChanged();
            if (track && !isDetached() && !isSupersededByNewerAttach()) {
                writeTeardownField(() => {
                    this.videoTrack = null;
                });
            }
            if (superseded) return;
            throw error;
        }
        if (isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
            releaseIfStillOwned();
            return;
        }
        if (currentVideoTrack !== track) {
            return;
        }
        /** @type {RTCRtpSender | null} */
        let videoSender;
        /** @type {PropertyDescriptor | null} */
        let videoSenderDescBefore;
        /** @type {PropertyDescriptor | null} */
        let videoSenderDescAfter = null;
        let videoSenderHadOwnData = false;
        let videoSenderHadOwnProp = false;
        let videoSenderChanged = false;
        let closeCountBeforeSender = 0;
        let initiateCountBeforeSender = 0;
        let replaceSuperseded = false;
        const isDataVideoSenderChanged = () => {
            if (videoSenderChanged) return true;
            if (!videoSender) return false;
            if (
                isOwnDataFieldChanged(
                    this,
                    "videoSender",
                    videoSender,
                    videoSenderHadOwnData,
                    true
                )
            ) {
                videoSenderChanged = true;
                return true;
            }
            if (videoSenderHadOwnProp) {
                try {
                    if (!Object.getOwnPropertyDescriptor(this, "videoSender")) {
                        videoSenderChanged = true;
                        return true;
                    }
                } catch {
                    videoSenderChanged = true;
                    return true;
                }
            }
            return false;
        };
        const isVideoSenderUnchanged = () => {
            if (videoSenderChanged || isDataVideoSenderChanged()) return false;
            try {
                const desc = Object.getOwnPropertyDescriptor(this, "videoSender");
                if (desc) {
                    if ("value" in desc) {
                        if (desc.value !== videoSender) {
                            videoSenderChanged = true;
                            return false;
                        }
                        return true;
                    }
                    if (typeof desc.get !== "function") {
                        videoSenderChanged = true;
                        return false;
                    }
                    if (
                        videoSenderDescAfter &&
                        typeof videoSenderDescAfter.get === "function" &&
                        desc.get === videoSenderDescAfter.get
                    ) {
                        return true;
                    }
                }
            } catch {
                videoSenderChanged = true;
                return false;
            }
            if (readTeardownField(() => this.videoSender) !== videoSender) {
                videoSenderChanged = true;
                return false;
            }
            return !isDataVideoSenderChanged();
        };
        try {
            closeCountBeforeSender = g3RtcCloseCounts.get(this) || 0;
            initiateCountBeforeSender = g3RtcInitiateCounts.get(this) || 0;
            try {
                videoSenderDescBefore = Object.getOwnPropertyDescriptor(this, "videoSender") || null;
            } catch {
                videoSenderDescBefore = null;
            }
            videoSender = this.videoSender;
            if (videoSender) {
                try {
                    videoSenderDescAfter = Object.getOwnPropertyDescriptor(this, "videoSender") || null;
                } catch {
                    videoSenderDescAfter = null;
                }
                videoSenderHadOwnData = Boolean(
                    (videoSenderDescBefore && "value" in videoSenderDescBefore) ||
                        (videoSenderDescAfter && "value" in videoSenderDescAfter)
                );
                videoSenderHadOwnProp = Boolean(videoSenderDescAfter);
            }
            if (isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
                releaseIfStillOwned();
                return;
            }
            if (
                (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender
            ) {
                return;
            }
            if (videoSender) {
                const preReplaceGeneration = this.videoGeneration;
                isDataVideoSenderChanged();
                if (
                    isDetached() ||
                    isDataVideoGenerationChanged() ||
                    isSupersededByNewerAttach() ||
                    !isSameMediaGeneration(generation, preReplaceGeneration)
                ) {
                    supersededByVideoGeneration = true;
                    releaseIfStillOwned();
                    return;
                }
                if (
                    (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                    (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender
                ) {
                    return;
                }
                const replaceTrack = this._replaceTrack;
                isDataVideoSenderChanged();
                if (isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
                    releaseIfStillOwned();
                    return;
                }
                if (
                    (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                    (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender
                ) {
                    return;
                }
                const isReplaceOwned = () => {
                    isDataVideoSenderChanged();
                    return (
                        !isDetached() &&
                        !isDataVideoGenerationChanged() &&
                        !isSupersededByNewerAttach() &&
                        (g3RtcCloseCounts.get(this) || 0) === closeCountBeforeSender &&
                        (g3RtcInitiateCounts.get(this) || 0) === initiateCountBeforeSender
                    );
                };
                const replaceResult = await awaitOwnedMediaValue(
                    replaceTrack.call(this, videoSender, track, () => {
                        isDataVideoSenderChanged();
                        return isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach();
                    }),
                    isReplaceOwned,
                    {
                        fallbackNativePromise: true,
                        observeSuperseded: isSupersededOrGenerationChanged,
                    }
                );
                replaceSuperseded = Boolean(replaceResult.superseded);
            }
        } catch (error) {
            const isSenderDropped = () =>
                (g3RtcCloseCounts.get(this) || 0) !== closeCountBeforeSender ||
                (g3RtcInitiateCounts.get(this) || 0) !== initiateCountBeforeSender;
            let superseded = isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach();
            if (!superseded) {
                try {
                    superseded = !isSameMediaGeneration(generation, this.videoGeneration);
                } catch {
                    // Treat unreadable generation as still current so the error surfaces.
                }
                if (superseded) {
                    supersededByVideoGeneration = true;
                }
            }
            if (
                !superseded &&
                !isDetached() &&
                !isDataVideoGenerationChanged() &&
                !isSupersededByNewerAttach() &&
                isSenderDropped()
            ) {
                return;
            }
            releaseIfStillOwned();
            if (superseded || isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
                return;
            }
            throw error;
        }
        if (videoSender) {
            const hasSameVideoSenderCounts = () =>
                (g3RtcVideoAttachCounts.get(this) || 0) === attachCount &&
                (g3RtcCloseCounts.get(this) || 0) === closeCountBeforeSender &&
                (g3RtcInitiateCounts.get(this) || 0) === initiateCountBeforeSender;
            if (
                !isDetached() &&
                !isDataVideoGenerationChanged() &&
                !isSupersededByNewerAttach() &&
                !hasSameVideoSenderCounts()
            ) {
                return;
            }
            const isVideoSenderStillOwned = () =>
                hasSameVideoSenderCounts() &&
                !isSupersededByNewerAttach() &&
                hasSameVideoSenderCounts();
            const clearOwnedVideoSender = () => {
                if (
                    !releaseIfStillOwned() ||
                    !isVideoSenderStillOwned() ||
                    isDataVideoSenderChanged() ||
                    readTeardownField(() => this.videoSender) !== videoSender ||
                    !isVideoSenderStillOwned()
                ) {
                    return;
                }
                runWebRtcTeardownMethod(this, "_clearSenderTrack", {
                    args: [videoSender],
                    shouldRun: isVideoSenderStillOwned,
                });
            };
            if (replaceSuperseded || isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach()) {
                clearOwnedVideoSender();
                return;
            }
            let postReplaceGeneration;
            try {
                postReplaceGeneration = this.videoGeneration;
            } catch (error) {
                const superseded = isDetached() || isDataVideoGenerationChanged() || isSupersededByNewerAttach();
                clearOwnedVideoSender();
                if (superseded) {
                    return;
                }
                throw error;
            }
            isDataVideoSenderChanged();
            if (
                isDetached() ||
                isDataVideoGenerationChanged() ||
                isSupersededByNewerAttach() ||
                !isSameMediaGeneration(generation, postReplaceGeneration)
            ) {
                supersededByVideoGeneration = true;
                clearOwnedVideoSender();
                return;
            }
            if (
                !isDetached() &&
                !isDataVideoGenerationChanged() &&
                isVideoSenderStillOwned() &&
                isVideoSenderUnchanged() &&
                !isDetached() &&
                !isDataVideoGenerationChanged() &&
                isVideoSenderStillOwned()
            ) {
                await G3RtcWebRtcManager.prototype._applyVideoSenderMaxFramerate.call(
                    this,
                    videoSender,
                    WEBRTC_MAX_VIDEO_FRAMERATE,
                    () =>
                        isDetached() ||
                        isDataVideoGenerationChanged() ||
                        !isVideoSenderStillOwned() ||
                        !isVideoSenderUnchanged() ||
                        isDetached() ||
                        isDataVideoGenerationChanged() ||
                        !isVideoSenderStillOwned()
                );
            }
        }
    }

    detachVideoStream() {
        const detachCount = (g3RtcVideoDetachCounts.get(this) || 0) + 1;
        g3RtcVideoDetachCounts.set(this, detachCount);
        const attachCount = g3RtcVideoAttachCounts.get(this) || 0;
        let isDataVideoGenerationChanged = createOwnDataChangeChecker(this, "videoGeneration");
        let supersededByVideoGeneration = false;
        const isVideoGenerationSuperseded = () => {
            if (isDataVideoGenerationChanged()) {
                supersededByVideoGeneration = true;
            }
            return supersededByVideoGeneration;
        };
        const isSuperseded = () =>
            (g3RtcVideoDetachCounts.get(this) || 0) !== detachCount ||
            (g3RtcVideoAttachCounts.get(this) || 0) !== attachCount ||
            isVideoGenerationSuperseded();
        bumpMediaGeneration(this, "videoGeneration", () => !isSuperseded());
        isDataVideoGenerationChanged = createOwnDataChangeChecker(this, "videoGeneration");
        if (isSuperseded()) return;
        writeTeardownField(() => {
            this.videoTrack = null;
        });
        if (isSuperseded()) return;
        const closeCountAtClear = g3RtcCloseCounts.get(this) || 0;
        const initiateCountAtClear = g3RtcInitiateCounts.get(this) || 0;
        const isSenderClearOwned = () =>
            !isSuperseded() &&
            (g3RtcCloseCounts.get(this) || 0) === closeCountAtClear &&
            (g3RtcInitiateCounts.get(this) || 0) === initiateCountAtClear;
        const videoSender = readTeardownField(() => this.videoSender);
        if (!isSenderClearOwned()) return;
        runWebRtcTeardownMethod(this, "_clearSenderTrack", {
            args: [videoSender],
            shouldRun: isSenderClearOwned,
        });
    }

    startStatsPolling() {
        const statsStartCountBeforeEntry = g3RtcStatsStartCounts.get(this) || 0;
        const statsStopCountBeforeEntry = g3RtcStatsStopCounts.get(this) || 0;
        const realStatsStopCountBeforeEntry = readWebRtcRealTeardownCount(this, "stopStatsPolling");
        const closeCountBeforeEntry = g3RtcCloseCounts.get(this) || 0;
        const initiateCountBeforeEntry = g3RtcInitiateCounts.get(this) || 0;
        let entryStopSuperseded = false;
        runWebRtcTeardownMethod(this, "stopStatsPolling", {
            shouldRun: () =>
                (g3RtcStatsStartCounts.get(this) || 0) === statsStartCountBeforeEntry &&
                readWebRtcRealTeardownCount(this, "stopStatsPolling") === realStatsStopCountBeforeEntry &&
                (g3RtcCloseCounts.get(this) || 0) === closeCountBeforeEntry &&
                (g3RtcInitiateCounts.get(this) || 0) === initiateCountBeforeEntry,
            onSuperseded: () => {
                entryStopSuperseded = true;
            },
        });
        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        const stopCount = g3RtcStatsStopCounts.get(this) || 0;
        const statsStartCountAfterEntry = g3RtcStatsStartCounts.get(this) || 0;
        if (
            entryStopSuperseded ||
            closeCount !== closeCountBeforeEntry ||
            initiateCount !== initiateCountBeforeEntry ||
            statsStartCountAfterEntry !== statsStartCountBeforeEntry ||
            stopCount > statsStopCountBeforeEntry + 1
        ) {
            return;
        }
        const startCount = statsStartCountAfterEntry + 1;
        g3RtcStatsStartCounts.set(this, startCount);
        const isPollOwned = () =>
            (g3RtcCloseCounts.get(this) || 0) === closeCount &&
            (g3RtcInitiateCounts.get(this) || 0) === initiateCount &&
            (g3RtcStatsStopCounts.get(this) || 0) === stopCount &&
            (g3RtcStatsStartCounts.get(this) || 0) === startCount;
        let hasInitialPc = false;
        /** @type {RTCPeerConnection | null} */
        let initialPc = null;
        try {
            initialPc = this.pc;
            hasInitialPc = true;
        } catch {
            // Direct callers may install a throwing pc getter; rely on lifecycle counters.
        }
        if (!isPollOwned()) return;
        let pcHadOwnData = false;
        let pcSwapped = false;
        if (hasInitialPc && initialPc) {
            try {
                const pcDesc = Object.getOwnPropertyDescriptor(this, "pc");
                pcHadOwnData = Boolean(pcDesc && "value" in pcDesc);
            } catch {
                pcSwapped = true;
            }
        }
        if (pcSwapped) return;
        g3RtcStatsOwnerPcs.delete(this);
        const isDataPcChanged = () => {
            if (pcSwapped) return true;
            if (!hasInitialPc || !initialPc) return false;
            if (isOwnDataFieldChanged(this, "pc", initialPc, pcHadOwnData, true)) {
                pcSwapped = true;
                return true;
            }
            return false;
        };
        const isPcChanged = () => {
            if (pcSwapped || isDataPcChanged()) return true;
            if (!hasInitialPc || !initialPc) return false;
            try {
                if (this.pc !== initialPc) {
                    pcSwapped = true;
                    return true;
                }
                return !isPollOwned() || isDataPcChanged();
            } catch {
                return !isPollOwned() || isDataPcChanged();
            }
        };
        const isOwned = () => !pcSwapped && isPollOwned() && !isPcChanged();
        if (!isOwned()) return;

        this.lastBytesReceived = 0;
        if (!isOwned()) return;
        this.lastBytesSent = 0;
        if (!isOwned()) return;
        const startTimeMs = readMediaPerformanceNow();
        if (!isOwned()) return;
        this.lastStatsTimeMs = Number.isFinite(startTimeMs) ? startTimeMs : 0;
        if (!isOwned()) return;

        let disarmed = false;
        /** @type {{ manager: G3RtcWebRtcManager, clearedIntervals: Set<unknown> }} */
        const armRecord = { manager: this, clearedIntervals: new Set() };
        activeG3RtcStatsArms.push(armRecord);
        const rollbackInterval = (targetInterval) => {
            disarmed = true;
            const closeBeforeRead = g3RtcCloseCounts.get(this) || 0;
            const stopBeforeRead = g3RtcStatsStopCounts.get(this) || 0;
            const isIntervalReplaced = () =>
                (g3RtcInitiateCounts.get(this) || 0) !== initiateCount ||
                (g3RtcStatsStartCounts.get(this) || 0) !== startCount;
            const isReadSuperseded = () =>
                isIntervalReplaced() ||
                (g3RtcCloseCounts.get(this) || 0) !== closeBeforeRead ||
                (g3RtcStatsStopCounts.get(this) || 0) !== stopBeforeRead;
            if (!isIntervalReplaced()) {
                const intervalState = readOwnedFieldState(
                    () => /** @type {unknown} */ (this.statsInterval),
                    targetInterval
                );
                if (!isReadSuperseded()) {
                    const replacedPc =
                        intervalState === "unreadable" &&
                        hasInitialPc &&
                        !!initialPc &&
                        readOwnedFieldState(() => this.pc, initialPc) === "replaced";
                    const alreadyCleared = armRecord.clearedIntervals.has(targetInterval);
                    if (
                        !isReadSuperseded() &&
                        (intervalState === "match" ||
                            (intervalState === "unreadable" && !replacedPc && !alreadyCleared))
                    ) {
                        writeTeardownField(() => {
                            this.statsInterval = null;
                        });
                    }
                }
            }
            if (!armRecord.clearedIntervals.has(targetInterval)) {
                clearIntervalQuietly(targetInterval);
            }
        };

        try {
            /** @type {ReturnType<typeof setInterval>} */
            let statsInterval;
            try {
                statsInterval = setInterval(async () => {
                    /** @type {RTCPeerConnection | null} */
                    let pc = null;
                    let tickPcSwapped = false;
                    const isTickStillOwned = () => {
                        if (disarmed || pcSwapped || tickPcSwapped || !isPollOwned() || isDataPcChanged()) {
                            return false;
                        }
                        if (!pc) return true;
                        try {
                            if (this.pc !== pc) {
                                tickPcSwapped = true;
                                if (hasInitialPc && initialPc && pc === initialPc) {
                                    pcSwapped = true;
                                }
                                return false;
                            }
                            return !disarmed && !pcSwapped && !tickPcSwapped && isPollOwned() && !isDataPcChanged();
                        } catch {
                            return !disarmed && !pcSwapped && !tickPcSwapped && isPollOwned() && !isDataPcChanged();
                        }
                    };
                    try {
                        if (disarmed || pcSwapped || !isPollOwned() || isDataPcChanged()) return;
                        pc = this.pc;
                        if (disarmed || pcSwapped || !isPollOwned() || isDataPcChanged()) return;
                        if (hasInitialPc && initialPc && pc !== initialPc) {
                            pcSwapped = true;
                            return;
                        }
                        if (!pc) return;
                        // Chrome still delivers stats after close(); a newer session
                        // reset the counters, and a closed one shows nothing.
                        const isTickCurrent = () => {
                            if (disarmed || pcSwapped || tickPcSwapped || !isPollOwned() || isDataPcChanged()) {
                                return false;
                            }
                            if (this.pc !== pc) {
                                tickPcSwapped = true;
                                if (hasInitialPc && initialPc && pc === initialPc) {
                                    pcSwapped = true;
                                }
                                return false;
                            }
                            return !disarmed && !pcSwapped && !tickPcSwapped && isPollOwned() && !isDataPcChanged();
                        };
                        const getStats = pc.getStats;
                        if (!isTickCurrent()) return;
                        const statsResult = await awaitOwnedMediaValue(getStats.call(pc), isTickCurrent, {
                            fallbackNativePromise: true,
                        });
                        if (statsResult.superseded || !isTickCurrent()) return;
                        const stats = /** @type {RTCStatsReport | null | undefined} */ (statsResult.value);
                        let bytesReceived = 0;
                        let hasBytesReceived = false;
                        let bytesSent = 0;
                        let hasBytesSent = false;
                        let packetsLost = 0;
                        let framesPerSecond = /** @type {number | null} */ (null);

                        const forEach = stats ? stats.forEach : null;
                        if (!isTickCurrent()) return;
                        if (typeof forEach === "function") {
                            forEach.call(stats, (report) => {
                                if (!isTickStillOwned()) return;
                                try {
                                    if (!report || typeof report !== "object") return;
                                    const type = report.type;
                                    if (!isTickStillOwned()) return;
                                    if (type === "inbound-rtp") {
                                        const received = report.bytesReceived;
                                        if (!isTickStillOwned()) return;
                                        if (
                                            typeof received === "number" &&
                                            Number.isFinite(received) &&
                                            received >= 0
                                        ) {
                                            bytesReceived += received;
                                            hasBytesReceived = true;
                                        }
                                        const lost = report.packetsLost;
                                        if (!isTickStillOwned()) return;
                                        if (typeof lost === "number" && Number.isFinite(lost)) {
                                            packetsLost += lost;
                                        }
                                        if (report.kind === "video") {
                                            if (!isTickStillOwned()) return;
                                            const fps = report.framesPerSecond;
                                            if (!isTickStillOwned()) return;
                                            if (
                                                typeof fps === "number" &&
                                                Number.isFinite(fps) &&
                                                fps >= 0
                                            ) {
                                                framesPerSecond = fps;
                                            }
                                        }
                                    } else if (type === "outbound-rtp") {
                                        const sent = report.bytesSent;
                                        if (!isTickStillOwned()) return;
                                        if (
                                            typeof sent === "number" &&
                                            Number.isFinite(sent) &&
                                            sent >= 0
                                        ) {
                                            bytesSent += sent;
                                            hasBytesSent = true;
                                        }
                                    }
                                } catch (reportErr) {
                                    if (isTickStillOwned()) {
                                        warnMediaQuietly("[WebRTC] stats report error:", reportErr);
                                    }
                                }
                            });
                        }

                        if (!isTickCurrent()) return;
                        const nowMs = readMediaPerformanceNow();
                        if (!isTickCurrent()) return;
                        const lastStatsTimeMs = this.lastStatsTimeMs;
                        if (!isTickCurrent()) return;
                        const hasFiniteClock =
                            Number.isFinite(nowMs) &&
                            typeof lastStatsTimeMs === "number" &&
                            Number.isFinite(lastStatsTimeMs);
                        const rawElapsedSec = hasFiniteClock
                            ? (nowMs - lastStatsTimeMs) / 1000
                            : NaN;
                        const elapsedSec =
                            Number.isFinite(rawElapsedSec) && rawElapsedSec > 0.001
                                ? rawElapsedSec
                                : 0.001;

                        let downKbps = 0;
                        if (hasBytesReceived && Number.isFinite(bytesReceived)) {
                            if (hasFiniteClock) {
                                const prevBytesReceived = this.lastBytesReceived;
                                if (!isTickCurrent()) return;
                                if (
                                    typeof prevBytesReceived === "number" &&
                                    Number.isFinite(prevBytesReceived) &&
                                    prevBytesReceived >= 0
                                ) {
                                    const candidate =
                                        Math.max(0, bytesReceived - prevBytesReceived) /
                                        1024 /
                                        elapsedSec;
                                    if (Number.isFinite(candidate)) downKbps = candidate;
                                }
                                this.lastBytesReceived = bytesReceived;
                                if (!isTickCurrent()) return;
                            } else if (Number.isFinite(nowMs)) {
                                this.lastBytesReceived = bytesReceived;
                                if (!isTickCurrent()) return;
                            }
                        }

                        let upKbps = 0;
                        if (hasBytesSent && Number.isFinite(bytesSent)) {
                            if (hasFiniteClock) {
                                const prevBytesSent = this.lastBytesSent;
                                if (!isTickCurrent()) return;
                                if (
                                    typeof prevBytesSent === "number" &&
                                    Number.isFinite(prevBytesSent) &&
                                    prevBytesSent >= 0
                                ) {
                                    const candidate =
                                        Math.max(0, bytesSent - prevBytesSent) /
                                        1024 /
                                        elapsedSec;
                                    if (Number.isFinite(candidate)) upKbps = candidate;
                                }
                                this.lastBytesSent = bytesSent;
                                if (!isTickCurrent()) return;
                            } else if (Number.isFinite(nowMs)) {
                                this.lastBytesSent = bytesSent;
                                if (!isTickCurrent()) return;
                            }
                        }

                        if (!Number.isFinite(packetsLost)) packetsLost = 0;
                        if (Number.isFinite(nowMs)) {
                            this.lastStatsTimeMs = nowMs;
                            if (!isTickCurrent()) return;
                        }

                        G3RtcWebRtcManager._setElementText("download-speed", downKbps.toFixed(2), isTickCurrent);
                        if (!isTickCurrent()) return;
                        G3RtcWebRtcManager._setElementText("upload-speed", upKbps.toFixed(2), isTickCurrent);
                        if (!isTickCurrent()) return;
                        G3RtcWebRtcManager._setElementText(
                            "webrtc-fps",
                            framesPerSecond !== null ? framesPerSecond.toFixed(1) : "--",
                            isTickCurrent
                        );
                        if (!isTickCurrent()) return;
                        G3RtcWebRtcManager._setElementText(
                            "webrtc-packet-loss",
                            String(packetsLost),
                            isTickCurrent
                        );
                    } catch (err) {
                        if (isTickStillOwned()) {
                            warnMediaQuietly("[WebRTC] stats polling error:", err);
                        }
                    }
                }, 2000);
            } catch (error) {
                disarmed = true;
                if (isOwned()) {
                    warnMediaQuietly("[WebRTC] Could not start stats polling:", error);
                }
                return;
            }
            if (!isOwned()) {
                disarmed = true;
                if (!armRecord.clearedIntervals.has(statsInterval)) {
                    clearIntervalQuietly(statsInterval);
                }
                return;
            }
            try {
                this.statsInterval = statsInterval;
            } catch (error) {
                rollbackInterval(statsInterval);
                throw error;
            }
            if (!isOwned()) {
                rollbackInterval(statsInterval);
            } else {
                g3RtcStatsOwnerPcs.set(this, { hasPc: hasInitialPc, pc: initialPc });
            }
        } finally {
            const idx = activeG3RtcStatsArms.lastIndexOf(armRecord);
            if (idx !== -1) activeG3RtcStatsArms.splice(idx, 1);
        }
    }

    stopStatsPolling() {
        const stopCount = (g3RtcStatsStopCounts.get(this) || 0) + 1;
        g3RtcStatsStopCounts.set(this, stopCount);
        g3RtcStatsOwnerPcs.delete(this);
        const startCount = g3RtcStatsStartCounts.get(this) || 0;
        const isSuperseded = () =>
            (g3RtcStatsStopCounts.get(this) || 0) !== stopCount ||
            (g3RtcStatsStartCounts.get(this) || 0) !== startCount;
        /** @type {unknown} */
        let interval = null;
        try {
            const readInterval = this.statsInterval;
            if (!isSuperseded()) {
                interval = readInterval;
            }
        } catch {
            // Best effort; continue teardown even if reading this.statsInterval throws.
        }
        if (!isSuperseded()) {
            try {
                this.statsInterval = null;
            } catch {
                // Best effort; continue teardown even if clearing this.statsInterval throws.
            }
        }
        if (interval !== null && interval !== undefined) {
            for (const arm of activeG3RtcStatsArms) {
                if (arm.manager === this) {
                    arm.clearedIntervals.add(interval);
                }
            }
            clearIntervalQuietly(interval);
        }
    }

    clearConnectTimer() {
        const clearCount = (g3RtcConnectTimerClearCounts.get(this) || 0) + 1;
        g3RtcConnectTimerClearCounts.set(this, clearCount);
        const armCount = g3RtcConnectTimerArmCounts.get(this) || 0;
        const isSuperseded = () =>
            (g3RtcConnectTimerClearCounts.get(this) || 0) !== clearCount ||
            (g3RtcConnectTimerArmCounts.get(this) || 0) !== armCount;
        /** @type {unknown} */
        let timer = null;
        try {
            const readTimer = this.connectTimer;
            if (!isSuperseded()) {
                timer = readTimer;
            }
        } catch {
            // Best effort; continue teardown even if reading this.connectTimer throws.
        }
        if (!isSuperseded()) {
            try {
                this.connectTimer = null;
            } catch {
                // Best effort; continue teardown even if clearing this.connectTimer throws.
            }
        }
        if (timer !== null && timer !== undefined) {
            for (const arm of activeG3RtcConnectTimerArms) {
                if (arm.manager === this) {
                    arm.clearedTimers.add(timer);
                }
            }
            clearTimeoutQuietly(timer);
        }
    }

    /**
     * Marks the metrics state as "failed" and runs onConnectionFailed() without
     * letting synchronous teardown close() calls overwrite "failed" with "closed".
     */
    _failConnection() {
        g3RtcFailConnectionCounts.set(this, (g3RtcFailConnectionCounts.get(this) || 0) + 1);
        const closeCount = g3RtcCloseCounts.get(this) || 0;
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        const isSuperseded = () =>
            (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCount;
        G3RtcWebRtcManager.showState("failed", () => !isSuperseded());
        if (isSuperseded()) return;
        const previousDepth = connectionFailureDepths.get(this) || 0;
        connectionFailureDepths.set(this, previousDepth + 1);
        writeTeardownField(() => {
            this.inConnectionFailed = true;
        });
        try {
            invokeMediaCallbackIf(this, "onConnectionFailed", () => !isSuperseded());
        } finally {
            if (previousDepth === 0) {
                connectionFailureDepths.delete(this);
            } else {
                connectionFailureDepths.set(this, previousDepth);
            }
            writeTeardownField(() => {
                this.inConnectionFailed = previousDepth > 0;
            });
        }
    }

    /**
     * Closes the peer connection.
     * @param {{keepLocalMedia?: boolean, markClosed?: boolean} | null} [options] -
     *     keepLocalMedia: keep the microphone and camera tracks for the next
     *     initiateSession(). markClosed: show "closed" in the metrics panel;
     *     false for a session whose media went over the WebSocket, which
     *     shows "n/a" there.
     */
    close(options = {}) {
        const closeCount = (g3RtcCloseCounts.get(this) || 0) + 1;
        g3RtcCloseCounts.set(this, closeCount);
        g3RtcStatsOwnerPcs.delete(this);
        const initiateCount = g3RtcInitiateCounts.get(this) || 0;
        const isSuperseded = () =>
            (g3RtcCloseCounts.get(this) || 0) !== closeCount ||
            (g3RtcInitiateCounts.get(this) || 0) !== initiateCount;
        for (const init of activeG3RtcInitiates) {
            if (init.manager === this) {
                init.protoClosed = true;
            }
        }
        const keepLocalMedia = readBooleanOption(options, "keepLocalMedia", false);
        if (isSuperseded()) return;
        if (!keepLocalMedia) {
            g3RtcFullCloseCounts.set(this, (g3RtcFullCloseCounts.get(this) || 0) + 1);
        }
        const markClosed = readBooleanOption(options, "markClosed", true);
        if (isSuperseded()) return;
        const statsStartCount = g3RtcStatsStartCounts.get(this) || 0;
        const realStatsStopCount = readWebRtcRealTeardownCount(this, "stopStatsPolling");
        runWebRtcTeardownMethod(this, "stopStatsPolling", {
            shouldRun: () =>
                !isSuperseded() &&
                (g3RtcStatsStartCounts.get(this) || 0) === statsStartCount &&
                readWebRtcRealTeardownCount(this, "stopStatsPolling") === realStatsStopCount,
        });
        if (isSuperseded()) return;
        const connectTimerArmCount = g3RtcConnectTimerArmCounts.get(this) || 0;
        const realConnectTimerClearCount = readWebRtcRealTeardownCount(this, "clearConnectTimer");
        runWebRtcTeardownMethod(this, "clearConnectTimer", {
            shouldRun: () =>
                !isSuperseded() &&
                (g3RtcConnectTimerArmCounts.get(this) || 0) === connectTimerArmCount &&
                readWebRtcRealTeardownCount(this, "clearConnectTimer") === realConnectTimerClearCount,
        });
        if (isSuperseded()) return;
        writeTeardownField(() => {
            this.hasConnected = false;
        });
        if (isSuperseded()) return;
        if (!keepLocalMedia) {
            const micStartCount = g3RtcMicStartCounts.get(this) || 0;
            const realMicStopCount = readWebRtcRealTeardownCount(this, "stopMicrophone");
            runWebRtcTeardownMethod(this, "stopMicrophone", {
                shouldRun: () =>
                    !isSuperseded() &&
                    (g3RtcMicStartCounts.get(this) || 0) === micStartCount &&
                    readWebRtcRealTeardownCount(this, "stopMicrophone") === realMicStopCount,
            });
            if (isSuperseded()) return;
            const videoAttachCount = g3RtcVideoAttachCounts.get(this) || 0;
            const realVideoDetachCount = readWebRtcRealTeardownCount(this, "detachVideoStream");
            runWebRtcTeardownMethod(this, "detachVideoStream", {
                shouldRun: () =>
                    !isSuperseded() &&
                    (g3RtcVideoAttachCounts.get(this) || 0) === videoAttachCount &&
                    readWebRtcRealTeardownCount(this, "detachVideoStream") === realVideoDetachCount,
            });
            if (isSuperseded()) return;
        }
        /** @type {RTCDataChannel | null} */
        let dataChannel = null;
        const readDataChannel = readTeardownField(() => this.dataChannel);
        if (!isSuperseded()) {
            dataChannel = readDataChannel;
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.dataChannel = null;
            });
        }
        if (dataChannel) {
            for (const init of activeG3RtcInitiates) {
                if (init.manager === this) {
                    init.closedResources.add(dataChannel);
                }
            }
        }
        G3RtcWebRtcManager._closeQuietly(dataChannel);
        if (isSuperseded()) return;
        /** @type {RTCPeerConnection | null} */
        let pc = null;
        const readPc = readTeardownField(() => this.pc);
        if (!isSuperseded()) {
            pc = readPc;
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.pc = null;
            });
        }
        if (pc) {
            for (const init of activeG3RtcInitiates) {
                if (init.manager === this) {
                    init.closedResources.add(pc);
                }
            }
        }
        G3RtcWebRtcManager._closeQuietly(pc);
        if (isSuperseded()) return;
        writeTeardownField(() => {
            this.audioSender = null;
        });
        if (isSuperseded()) return;
        writeTeardownField(() => {
            this.videoSender = null;
        });
        if (isSuperseded()) return;
        /** @type {unknown} */
        let onSendersDropped = null;
        try {
            onSendersDropped = this.onSendersDropped;
        } catch (error) {
            if (!isSuperseded()) {
                warnMediaQuietly("[WebRTC] Error reading onSendersDropped:", error);
            }
        }
        if (isSuperseded()) return;
        /** @type {unknown[]} */
        const droppedCallbacks = [];
        if (
            onSendersDropped &&
            (typeof onSendersDropped === "object" || typeof onSendersDropped === "function")
        ) {
            try {
                const getIterator =
                    /** @type {{ [Symbol.iterator]?: unknown }} */ (onSendersDropped)[
                        Symbol.iterator
                    ];
                if (!isSuperseded() && typeof getIterator === "function") {
                    const iter = getIterator.call(onSendersDropped);
                    if (!isSuperseded() && iter && (typeof iter === "object" || typeof iter === "function")) {
                        const next = /** @type {{ next?: unknown }} */ (iter).next;
                        if (!isSuperseded() && typeof next === "function") {
                            while (!isSuperseded()) {
                                const step = next.call(iter);
                                if (
                                    isSuperseded() ||
                                    !step ||
                                    (typeof step !== "object" && typeof step !== "function") ||
                                    step.done
                                ) {
                                    break;
                                }
                                droppedCallbacks.push(step.value);
                            }
                        }
                    }
                }
            } catch (error) {
                if (!isSuperseded()) {
                    warnMediaQuietly("[WebRTC] Error reading sender-dropped callbacks:", error);
                }
            }
            if (!isSuperseded()) {
                try {
                    const clear = /** @type {{ clear?: unknown }} */ (onSendersDropped).clear;
                    if (!isSuperseded() && typeof clear === "function") {
                        clear.call(onSendersDropped);
                    }
                } catch (error) {
                    if (!isSuperseded()) {
                        warnMediaQuietly("[WebRTC] Error clearing onSendersDropped:", error);
                    }
                }
            }
        }
        if (!isSuperseded()) {
            writeTeardownField(() => {
                this.remoteStream = null;
            });
        }
        for (const markDropped of droppedCallbacks) {
            try {
                if (typeof markDropped === "function") markDropped();
            } catch (error) {
                if (!isSuperseded()) {
                    warnMediaQuietly("[WebRTC] Error in sender-dropped callback:", error);
                }
            }
        }
        if (isSuperseded()) return;
        try {
            const videoEl =
                readTeardownField(() => this.videoPlayerElement) ||
                (!isSuperseded()
                    ? /** @type {HTMLVideoElement | null} */ (
                          G3RtcWebRtcManager._getElementById("video_player", () => !isSuperseded())
                      )
                    : null);
            if (!isSuperseded() && videoEl && videoEl.srcObject && !isSuperseded()) {
                videoEl.srcObject = null;
            }
        } catch (error) {
            if (!isSuperseded()) {
                warnMediaQuietly("[WebRTC] Error clearing video srcObject:", error);
            }
        }
        if (isSuperseded()) return;
        // The speed readouts are reset by GeminiLiveAPI, which owns them for
        // both transports; these two are WebRTC's alone.
        G3RtcWebRtcManager._setElementText("webrtc-fps", "--", () => !isSuperseded());
        if (isSuperseded()) return;
        G3RtcWebRtcManager._setElementText("webrtc-packet-loss", "0", () => !isSuperseded());
        if (isSuperseded()) return;
        const inConnectionFailed =
            (connectionFailureDepths.get(this) || 0) > 0 ||
            Boolean(readTeardownField(() => this.inConnectionFailed));
        if (!isSuperseded() && markClosed && !inConnectionFailed) {
            G3RtcWebRtcManager.showState("closed", () => !isSuperseded());
        }
    }

    /**
     * Looks up a DOM element when running in a browser document.
     * @param {string} id
     * @param {(() => boolean) | null} [isStillOwned=null]
     * @returns {HTMLElement | null}
     */
    static _getElementById(id, isStillOwned = null) {
        return getDocumentElementById(id, isStillOwned);
    }

    /**
     * Sets a metrics element's textContent when available without throwing on DOM errors.
     * @param {string} id
     * @param {string} text
     * @param {(() => boolean) | undefined} [shouldWrite]
     */
    static _setElementText(id, text, shouldWrite) {
        let checkingShouldWrite = false;
        try {
            const el = G3RtcWebRtcManager._getElementById(id, shouldWrite || null);
            if (typeof shouldWrite === "function") {
                checkingShouldWrite = true;
                const allowed = shouldWrite();
                checkingShouldWrite = false;
                if (!allowed) {
                    return;
                }
            }
            if (el) {
                el.textContent = text;
            }
        } catch (error) {
            let logError = true;
            if (!checkingShouldWrite && typeof shouldWrite === "function") {
                try {
                    logError = Boolean(shouldWrite());
                } catch {
                    logError = true;
                }
            }
            if (logError) {
                warnMediaQuietly(`[WebRTC] Error updating #${formatMediaLabel(id)}:`, error);
            }
        }
    }

    /**
     * Shows the connection state in the metrics panel.
     * @param {string} state
     * @param {(() => boolean) | undefined} [shouldWrite]
     */
    static showState(state, shouldWrite) {
        G3RtcWebRtcManager._setElementText("webrtc-state", state, shouldWrite);
    }
}

logMediaQuietly("loaded live-media-manager.js");

