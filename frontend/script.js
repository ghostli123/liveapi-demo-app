// @ts-check
/**
 * Global application state and UI coordinator for the Gemini Realtime Demo web application.
 * Manages WebSocket connections, media devices (camera/mic/screen), Cookie persistence,
 * tool/function calling declarations, and secure DOM manipulations.
 */

/* global GeminiLiveAPI, LiveAudioOutputManager, LiveVideoOutputManager, LiveAudioInputManager,
   MicLevelMeter, LiveVideoManager, LiveScreenManager, getAvatarVideoElement, parseIntervalMs,
   stopStreamTracks, AUDIO_INTERVAL_MS, VIDEO_INTERVAL_MS -- from
   gemini-live-api.js and live-media-manager.js, loaded before this script (see index.html) */

// --- Application Configuration ---
const isHttps = window.location.protocol === "https:";
const wsProtocol = isHttps ? "wss:" : "ws:";
const host = window.location.host;

const AppConfig = {
    PROXY_URL: `${wsProtocol}//${host}/ws`,
    CONTROL_URL: "/api/control",
    FR_SERVICE_URL: "/api/post_endpoint",
};

// --- Secure UI Management ---
/**
 * The members this script uses on form controls: native inputs and selects,
 * and their Material Web counterparts (md-outlined-select, md-checkbox, ...),
 * which tsc has no types for. Not every control has every member.
 * @typedef {HTMLElement & {
 *     value: string,
 *     checked: boolean,
 *     disabled: boolean,
 *     options?: Iterable<{value: string}>,
 *     updateComplete?: Promise<unknown>,
 * }} FormControl
 */

let hiddenUpdateCounter = 0;
/** @type {Map<unknown, number>} */
const activeHiddenUpdateById = new Map();
/** @type {WeakMap<object, number>} */
const hiddenGenerationByElement = new WeakMap();

let disabledUpdateCounter = 0;
/** @type {Map<unknown, number>} */
const activeDisabledUpdateById = new Map();
/** @type {WeakMap<object, number>} */
const disabledGenerationByElement = new WeakMap();

let textUpdateCounter = 0;
/** @type {Map<unknown, number>} */
const activeTextUpdateById = new Map();
/** @type {WeakMap<object, number>} */
const textGenerationByElement = new WeakMap();

let selectDisabledCounter = 0;
/** @type {Map<unknown, number>} */
const activeSelectDisabledById = new Map();
/** @type {WeakMap<object, number>} */
const selectDisabledGenerationByElement = new WeakMap();

let buttonWithIconCounter = 0;
/** @type {Map<unknown, number>} */
const activeButtonWithIconById = new Map();
/** @type {WeakMap<object, number>} */
const buttonWithIconGenerationByElement = new WeakMap();

let showModalGeneration = 0;

/**
 * Formats a diagnostic label or element ID without invoking user-defined
 * `toString()` / `valueOf()` or throwing on `Symbol` or `Object.create(null)`.
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function formatScriptLabel(value, fallback = "unknown") {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
        return String(value);
    }
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    return fallback;
}

/**
 * Updates `#id.hidden` unless superseded by a re-entrant update on the same ID
 * or element, or by an optional caller ownership predicate.
 * @param {typeof AppUI} ui
 * @param {string} id
 * @param {boolean} hidden
 * @param {(() => boolean) | undefined} [isCallerOwned]
 */
function setOwnedHidden(ui, id, hidden, isCallerOwned) {
    if (isCallerOwned && !isCallerOwned()) return;
    const gen = ++hiddenUpdateCounter;
    activeHiddenUpdateById.set(id, gen);
    try {
        const el = ui.getElement(id);
        if (
            !el ||
            activeHiddenUpdateById.get(id) !== gen ||
            (isCallerOwned && (!isCallerOwned() || activeHiddenUpdateById.get(id) !== gen))
        ) {
            return;
        }
        const trackEl = typeof el === "object" || typeof el === "function";
        if (trackEl) hiddenGenerationByElement.set(el, gen);
        const isStillOwned = () =>
            activeHiddenUpdateById.get(id) === gen &&
            (!trackEl || hiddenGenerationByElement.get(el) === gen) &&
            (!isCallerOwned ||
                (isCallerOwned() &&
                    activeHiddenUpdateById.get(id) === gen &&
                    (!trackEl || hiddenGenerationByElement.get(el) === gen)));
        try {
            el.hidden = hidden;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update hidden state for #${formatScriptLabel(id)}:`, error);
        }
    } finally {
        if (activeHiddenUpdateById.get(id) === gen) {
            activeHiddenUpdateById.delete(id);
        }
    }
}

/**
 * Updates `#id.disabled` unless superseded by a re-entrant update on the same
 * ID or element, or by an optional caller ownership predicate.
 * @param {typeof AppUI} ui
 * @param {string} id
 * @param {boolean} disabled
 * @param {(() => boolean) | undefined} [isCallerOwned]
 */
function setOwnedDisabled(ui, id, disabled, isCallerOwned) {
    if (isCallerOwned && !isCallerOwned()) return;
    const gen = ++disabledUpdateCounter;
    activeDisabledUpdateById.set(id, gen);
    try {
        const el = ui.getControl(id);
        if (
            !el ||
            activeDisabledUpdateById.get(id) !== gen ||
            (isCallerOwned && (!isCallerOwned() || activeDisabledUpdateById.get(id) !== gen))
        ) {
            return;
        }
        const trackEl = typeof el === "object" || typeof el === "function";
        if (trackEl) disabledGenerationByElement.set(el, gen);
        const isStillOwned = () =>
            activeDisabledUpdateById.get(id) === gen &&
            (!trackEl || disabledGenerationByElement.get(el) === gen) &&
            (!isCallerOwned ||
                (isCallerOwned() &&
                    activeDisabledUpdateById.get(id) === gen &&
                    (!trackEl || disabledGenerationByElement.get(el) === gen)));
        try {
            el.disabled = disabled;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update disabled state for #${formatScriptLabel(id)}:`, error);
        }
    } finally {
        if (activeDisabledUpdateById.get(id) === gen) {
            activeDisabledUpdateById.delete(id);
        }
    }
}

/**
 * Disables a Material select and updates `aria-disabled` unless superseded by
 * a re-entrant update on the same ID or element, or by an optional caller
 * ownership predicate.
 * @param {typeof AppUI} ui
 * @param {string} id
 * @param {boolean} disabled
 * @param {(() => boolean) | undefined} [isCallerOwned]
 */
function setOwnedSelectDisabled(ui, id, disabled, isCallerOwned) {
    if (isCallerOwned && !isCallerOwned()) return;
    const gen = ++selectDisabledCounter;
    activeSelectDisabledById.set(id, gen);
    try {
        const el = ui.getControl(id);
        if (
            !el ||
            activeSelectDisabledById.get(id) !== gen ||
            (isCallerOwned && (!isCallerOwned() || activeSelectDisabledById.get(id) !== gen))
        ) {
            return;
        }
        const trackEl = typeof el === "object" || typeof el === "function";
        if (trackEl) selectDisabledGenerationByElement.set(el, gen);
        const isStillOwned = () =>
            activeSelectDisabledById.get(id) === gen &&
            (!trackEl || selectDisabledGenerationByElement.get(el) === gen) &&
            (!isCallerOwned ||
                (isCallerOwned() &&
                    activeSelectDisabledById.get(id) === gen &&
                    (!trackEl || selectDisabledGenerationByElement.get(el) === gen)));
        const isDisabled = Boolean(disabled);
        try {
            el.disabled = isDisabled;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update disabled state for #${formatScriptLabel(id)}:`, error);
        }
        if (!isStillOwned()) return;
        try {
            const setAttribute = el.setAttribute;
            if (!isStillOwned()) return;
            if (typeof setAttribute === "function") {
                setAttribute.call(el, "aria-disabled", String(isDisabled));
            }
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update aria-disabled for #${formatScriptLabel(id)}:`, error);
        }
    } finally {
        if (activeSelectDisabledById.get(id) === gen) {
            activeSelectDisabledById.delete(id);
        }
    }
}

/**
 * Updates `#id.textContent` unless superseded by a re-entrant update on the
 * same ID or element, or by an optional caller ownership predicate.
 * @param {typeof AppUI} ui
 * @param {string} id
 * @param {string} text
 * @param {(() => boolean) | undefined} [isCallerOwned]
 */
function setOwnedText(ui, id, text, isCallerOwned) {
    if (isCallerOwned && !isCallerOwned()) return;
    const gen = ++textUpdateCounter;
    activeTextUpdateById.set(id, gen);
    try {
        const el = ui.getElement(id);
        if (
            !el ||
            activeTextUpdateById.get(id) !== gen ||
            (isCallerOwned && (!isCallerOwned() || activeTextUpdateById.get(id) !== gen))
        ) {
            return;
        }
        const trackEl = typeof el === "object" || typeof el === "function";
        if (trackEl) textGenerationByElement.set(el, gen);
        const isStillOwned = () =>
            activeTextUpdateById.get(id) === gen &&
            (!trackEl || textGenerationByElement.get(el) === gen) &&
            (!isCallerOwned ||
                (isCallerOwned() &&
                    activeTextUpdateById.get(id) === gen &&
                    (!trackEl || textGenerationByElement.get(el) === gen)));
        try {
            el.textContent = text; // Secure against XSS
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update text for #${formatScriptLabel(id)}:`, error);
        }
    } finally {
        if (activeTextUpdateById.get(id) === gen) {
            activeTextUpdateById.delete(id);
        }
    }
}

/**
 * Rebuilds a button's icon and label unless superseded by a re-entrant update
 * on the same ID or element, or by an optional caller ownership predicate.
 * @param {typeof AppUI} ui
 * @param {string} id
 * @param {string} iconName
 * @param {string} text
 * @param {(() => boolean) | undefined} [isCallerOwned]
 */
function setOwnedButtonWithIcon(ui, id, iconName, text, isCallerOwned) {
    if (isCallerOwned && !isCallerOwned()) return;
    const gen = ++buttonWithIconCounter;
    activeButtonWithIconById.set(id, gen);
    try {
        const button = ui.getElement(id);
        if (
            !button ||
            activeButtonWithIconById.get(id) !== gen ||
            (isCallerOwned && (!isCallerOwned() || activeButtonWithIconById.get(id) !== gen))
        ) {
            return;
        }
        const trackButton = typeof button === "object" || typeof button === "function";
        if (trackButton) buttonWithIconGenerationByElement.set(button, gen);
        const isStillOwned = () =>
            activeButtonWithIconById.get(id) === gen &&
            (!trackButton || buttonWithIconGenerationByElement.get(button) === gen) &&
            (!isCallerOwned ||
                (isCallerOwned() &&
                    activeButtonWithIconById.get(id) === gen &&
                    (!trackButton || buttonWithIconGenerationByElement.get(button) === gen)));
        try {
            const label = text == null ? "" : String(text);
            if (!isStillOwned()) return;
            const replaceChildren = button.replaceChildren;
            if (!isStillOwned()) return;
            if (typeof replaceChildren === "function") {
                replaceChildren.call(button); // Safe DOM construction
                if (!isStillOwned()) return;
            }
            const appendChild = button.appendChild;
            if (!isStillOwned()) return;
            const doc = typeof appendChild === "function" ? globalThis.document : null;
            if (!isStillOwned()) return;
            const createTextNode = doc ? doc.createTextNode : null;
            if (!isStillOwned()) return;
            if (typeof appendChild !== "function" || !doc || typeof createTextNode !== "function") {
                button.textContent = label;
                return;
            }
            if (iconName) {
                try {
                    const createElement = doc.createElement;
                    if (!isStillOwned()) return;
                    if (typeof createElement === "function") {
                        const span = createElement.call(doc, "span");
                        if (!isStillOwned()) return;
                        if (span) {
                            span.className = "material-icons";
                            if (!isStillOwned()) return;
                            const setAttribute = span.setAttribute;
                            if (!isStillOwned()) return;
                            if (typeof setAttribute === "function") {
                                setAttribute.call(span, "aria-hidden", "true"); // The ligature name isn't a label.
                                if (!isStillOwned()) return;
                            }
                            const iconLabel = String(iconName);
                            if (!isStillOwned()) return;
                            span.textContent = iconLabel;
                            if (!isStillOwned()) return;
                            appendChild.call(button, span);
                            if (!isStillOwned()) return;
                        }
                    }
                } catch (error) {
                    if (!isStillOwned()) return;
                    errorScriptQuietly(`Failed to render icon for #${formatScriptLabel(id)}:`, error);
                }
            }
            if (!isStillOwned()) return;
            const textNode = createTextNode.call(doc, " " + label);
            if (!isStillOwned()) return;
            appendChild.call(button, textNode);
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update button #${formatScriptLabel(id)}:`, error);
        }
    } finally {
        if (activeButtonWithIconById.get(id) === gen) {
            activeButtonWithIconById.delete(id);
        }
    }
}

const AppUI = {
    getElement(id) {
        try {
            const doc = globalThis.document;
            if (!doc) return null;
            const getById = doc.getElementById;
            if (typeof getById !== "function") return null;
            return getById.call(doc, id) || null;
        } catch {
            return null;
        }
    },
    /** @returns {FormControl | null} */
    getControl(id) {
        return /** @type {FormControl | null} */ (this.getElement(id));
    },
    /** True if the element is hidden or missing. */
    isHidden(id) {
        const el = this.getElement(id);
        if (!el) return true;
        try {
            return Boolean(el.hidden);
        } catch {
            return true;
        }
    },
    /**
     * @param {string} id
     * @param {boolean} hidden
     * @param {(() => boolean) | undefined} [isCallerOwned]
     */
    setHidden(id, hidden, isCallerOwned) {
        setOwnedHidden(this, id, hidden, isCallerOwned);
    },
    /**
     * @param {string} id
     * @param {boolean} disabled
     * @param {(() => boolean) | undefined} [isCallerOwned]
     */
    setDisabled(id, disabled, isCallerOwned) {
        setOwnedDisabled(this, id, disabled, isCallerOwned);
    },
    /**
     * Disables a Material select and says so in aria-disabled, which axe
     * reads (it doesn't count a custom element's `disabled`), so the dimmed
     * label of an inactive select isn't reported as low contrast.
     * @param {string} id
     * @param {boolean} disabled
     * @param {(() => boolean) | undefined} [isCallerOwned]
     */
    setSelectDisabled(id, disabled, isCallerOwned) {
        setOwnedSelectDisabled(this, id, disabled, isCallerOwned);
    },
    /**
     * @param {string} id
     * @param {string} text
     * @param {(() => boolean) | undefined} [isCallerOwned]
     */
    setText(id, text, isCallerOwned) {
        setOwnedText(this, id, text, isCallerOwned);
    },
    getValue(id, fallback = "") {
        const el = this.getControl(id);
        if (!el) return fallback;
        try {
            const value = el.value;
            return typeof value === "string" ? value : fallback;
        } catch {
            return fallback;
        }
    },
    getChecked(id, fallback = false) {
        const el = this.getControl(id);
        if (!el) return fallback;
        try {
            const checked = el.checked;
            return typeof checked === "boolean" ? checked : fallback;
        } catch {
            return fallback;
        }
    },
    showModal(message) {
        const gen = ++showModalGeneration;
        const isStillOwned = () => showModalGeneration === gen;
        const dialog = /** @type {(HTMLElement & {show?: () => void}) | null} */ (
            this.getElement("dialog")
        );
        if (!isStillOwned()) return;
        const dialogMessage = this.getElement("dialogMessage");
        if (!isStillOwned()) return;
        if (dialogMessage) {
            let text = "";
            if (message != null) {
                try {
                    text = typeof message === "string" ? message : String(message);
                } catch (error) {
                    if (!isStillOwned()) return;
                    errorScriptQuietly("Failed to format modal dialog message:", error);
                    if (!isStillOwned()) return;
                }
            }
            if (!isStillOwned()) return;
            try {
                dialogMessage.textContent = text; // Secure against XSS
            } catch (error) {
                if (!isStillOwned()) return;
                errorScriptQuietly("Failed to set modal dialog message:", error);
            }
            if (!isStillOwned()) return;
        }
        if (!dialog) return;
        try {
            const show = dialog.show;
            if (!isStillOwned()) return;
            if (typeof show === "function") {
                show.call(dialog);
            }
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to show modal dialog:", error);
        }
    },
    /**
     * @param {string} id
     * @param {string} iconName
     * @param {string} text
     * @param {(() => boolean) | undefined} [isCallerOwned]
     */
    setButtonWithIcon(id, iconName, text, isCallerOwned) {
        setOwnedButtonWithIcon(this, id, iconName, text, isCallerOwned);
    },
};

// --- Application State Coordinator ---
// The managers are created as the script loads (it is deferred, so the DOM is
// parsed); initApplicationManagers() then wires their callbacks.
const AppState = {
    geminiLiveApi: new GeminiLiveAPI(AppConfig.PROXY_URL, AppConfig.CONTROL_URL, AppConfig.FR_SERVICE_URL),
    liveAudioOutputManager: new LiveAudioOutputManager(),
    liveVideoOutputManager: new LiveVideoOutputManager(),
    liveAudioInputManager: new LiveAudioInputManager(),
    micLevelMeter: new MicLevelMeter(() => {}), // onLevel is set in initApplicationManagers().
    // Camera and screen sharing share the preview <video> and <canvas>.
    liveVideoManager: new LiveVideoManager(AppUI.getElement("video"), AppUI.getElement("canvas")),
    liveScreenManager: new LiveScreenManager(AppUI.getElement("video"), AppUI.getElement("canvas")),
    customVoiceBase64: "",
    // The avatar for the next Connect; an empty image means the stock avatar.
    // Applied in connectBtnClick, so a choice made while connected doesn't
    // reach the current session's resumes.
    customAvatar: { image: "", mimeType: "image/png" },
    /** @type {object[] | null} */
    functionCallDefinition: null,
    /** @type {MediaRecorder | null} */
    mediaRecorder: null,
    isRecording: false,
    userTurnActive: false, // Between "Start speaking" and "Done speaking"
    wsAudioStreamActive: false, // WebSocket mic capture started on the current connection
    /** @type {(() => void) | null} */
    cancelRecording: null, // Stops the voice recording in progress, if any
    /** @type {(() => void) | null} */
    cleanupRecording: null, // Releases the active recording's stream, timer, and state
    recordingAttempt: 0, // Advanced by each Record click and by closing the dialog
    /** @type {HTMLElement | null} */
    modalOpener: null, // Had focus when the branded-voice dialog opened; gets it back on close
    turnStarting: false, // "Start speaking" is waiting for the microphone
    turnAttempt: 0, // Advanced by each "Start speaking" wait, mic stop/switch, resume, or session end
    /** @type {string | null} */
    preferredTransport: null, // The transport the user last picked
    recordingStartTime: 0, // performance.now() when the voice recording started
    // Advanced by each choice of that kind, so a slow read that a later choice
    // superseded is dropped rather than applied when it finishes.
    avatarAttempt: 0, // Avatar file, sample image or stock avatar
    voiceAttempt: 0, // Voice file, recorded take or voice picked from the dropdown
    fcAttempt: 0, // Function declarations file or Remove
    deviceListAttempt: 0, // Device-list refresh (page load, device change, mic or camera grant)
    micAttempt: 0, // Microphone start, switch, stop, or session end
    videoAttempt: 0, // Camera/screen capture start, switch, stop, track end, or session end
    /** @type {"camera" | "screen" | null} */
    videoOwner: null, // Which source claimed the current videoAttempt
};

// Private fallback values used when AppState is frozen or a tracked property is
// non-writable / throws on write, so internal transitions do not stall on stale
// AppState values while staying synchronized whenever writes succeed.
const AppStateFallback = {
    turnStarting: { active: false, value: false },
    isRecording: { active: false, value: false },
    customVoiceBase64: { active: false, value: "" },
    userTurnActive: { active: false, value: false },
    wsAudioStreamActive: { active: false, value: false },
    customAvatar: { active: false, value: { image: "", mimeType: "image/png" } },
    /** @type {{ active: boolean, value: object[] | null }} */
    functionCallDefinition: { active: false, value: null },
    /** @type {{ active: boolean, value: "camera" | "screen" | null }} */
    videoOwner: { active: false, value: null },
    /** @type {{ active: boolean, value: string | null }} */
    preferredTransport: { active: false, value: null },
};

// Monotonic per-key write generations so a superseded outer setAppState() or
// writeAppStateWithFallback() cannot clear or overwrite a newer re-entrant
// write's AppStateFallback entry.
const AppStateWriteGenerations = {
    turnStarting: 0,
    isRecording: 0,
    customVoiceBase64: 0,
    userTurnActive: 0,
    wsAudioStreamActive: 0,
    customAvatar: 0,
    functionCallDefinition: 0,
    videoOwner: 0,
    preferredTransport: 0,
};

/** @typedef {"micAttempt" | "videoAttempt" | "turnAttempt" | "avatarAttempt" | "voiceAttempt" | "fcAttempt" | "deviceListAttempt" | "recordingAttempt"} AttemptKey */

// Private monotonic counters advanced alongside AppState[key] in nextAttempt()
// and bumpAttempt(), so supersession is still detected when AppState is frozen
// or an attempt property is non-writable / throws on write.
const AppStateAttemptCounts = {
    micAttempt: 0,
    videoAttempt: 0,
    turnAttempt: 0,
    avatarAttempt: 0,
    voiceAttempt: 0,
    fcAttempt: 0,
    deviceListAttempt: 0,
    recordingAttempt: 0,
};

/** @type {Record<AttemptKey, { count: number, attempt: number | undefined } | null>} */
const AppStateAttemptLastBumped = {
    micAttempt: null,
    videoAttempt: null,
    turnAttempt: null,
    avatarAttempt: null,
    voiceAttempt: null,
    fcAttempt: null,
    deviceListAttempt: null,
    recordingAttempt: null,
};

// --- Manager Callbacks ---
function initApplicationManagers() {
    const api = AppState.geminiLiveApi;
    if (api) {
        api.onErrorMessage = (message) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const modalOpenAtStart = modalOpenAttemptCount;
            const dialogGenAtStart = showModalGeneration;
            const isSameEnd = () =>
                endSessionCount === sessionAtStart + 1 &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            endSession();
            if (!isSameEnd()) return;
            runCleanupStep("report error in chat", () => newErrorMessage(message), isSameEnd);
            if (
                !isSameEnd() ||
                modalOpenAttemptCount !== modalOpenAtStart ||
                showModalGeneration !== dialogGenAtStart
            ) {
                return;
            }
            AppUI.showModal(message);
        };

        api.onIdleTimeout = (message) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const modalOpenAtStart = modalOpenAttemptCount;
            const dialogGenAtStart = showModalGeneration;
            const isSameEnd = () =>
                endSessionCount === sessionAtStart + 1 &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            endSession();
            if (!isSameEnd()) return;
            runCleanupStep("report idle timeout in chat", () => newSystemMessage(message), isSameEnd);
            if (
                !isSameEnd() ||
                modalOpenAttemptCount !== modalOpenAtStart ||
                showModalGeneration !== dialogGenAtStart
            ) {
                return;
            }
            AppUI.showModal(message);
        };
        api.onReceiveResponse = handleReceiveResponse;
        api.onTransportFallback = () => {
            const sessionAtStart = endSessionCount;
            const resumeAtStart = resumeAttempt;
            const isSameSession = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
            const videoOutput = /** @type {LiveVideoOutputManager | null | undefined} */ (
                readProp(AppState, "liveVideoOutputManager")
            );
            if (!isSameSession()) return;
            const initMediaSource = readProp(videoOutput, "initMediaSource");
            if (!isSameSession()) return;
            if (videoOutput && typeof initMediaSource === "function") {
                runCleanupStep(
                    "initMediaSource on transport fallback",
                    () => {
                        initMediaSource.call(videoOutput);
                    },
                    isSameSession
                );
            }
            if (!isSameSession()) return;
            setOwnedText(AppUI, "active-transport", "WebSocket", isSameSession);
            if (!isSameSession()) return;
            setOwnedText(AppUI, "webrtc-state", "n/a", isSameSession);
            if (!isSameSession()) return;
            runCleanupStep(
                "report transport fallback in chat",
                () => newSystemMessage("This endpoint didn't accept WebRTC, so media uses the WebSocket."),
                isSameSession
            );
            if (!isSameSession()) return;
            // On a resume, input that was on went over the peer connection, which
            // is closed now (with the WebRTC mic). Send it over the WebSocket.
            const micOn = isMicOn();
            if (!isSameSession()) return;
            if (micOn) {
                startAudioInput();
                if (!isSameSession()) return;
            }
            const videoManager = /** @type {LiveVideoManager | null | undefined} */ (
                readProp(AppState, "liveVideoManager")
            );
            if (!isSameSession()) return;
            const startVideoFrames = readProp(videoManager, "startSendingFrames");
            if (!isSameSession()) return;
            if (videoManager && typeof startVideoFrames === "function") {
                runCleanupStep(
                    "startSendingFrames(camera) on transport fallback",
                    () => {
                        startVideoFrames.call(videoManager);
                    },
                    isSameSession
                );
            }
            if (!isSameSession()) return;
            const screenManager = /** @type {LiveScreenManager | null | undefined} */ (
                readProp(AppState, "liveScreenManager")
            );
            if (!isSameSession()) return;
            const startScreenFrames = readProp(screenManager, "startSendingFrames");
            if (!isSameSession()) return;
            if (screenManager && typeof startScreenFrames === "function") {
                runCleanupStep(
                    "startSendingFrames(screen) on transport fallback",
                    () => {
                        startScreenFrames.call(screenManager);
                    },
                    isSameSession
                );
            }
        };
        api.onReconnectNeeded = () => {
            const sessionAtStart = endSessionCount;
            const resumeAtStart = resumeAttempt;
            const isSameSession = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
            runCleanupStep(
                "report reconnect in chat",
                () => newSystemMessage("The server restarted. Resuming the session..."),
                isSameSession
            );
            if (!isSameSession()) return;
            handleSessionResumptionReconnect();
        };
    }
    // Using the page counts as activity for the idle timeout. Capture, so
    // controls that stop propagation still count.
    /** @type {Document | null} */
    let doc = null;
    try {
        doc = globalThis.document || null;
    } catch {
        // Ignore throwing document getter in non-browser hosts.
    }
    if (doc) {
        const notePageActivity = () => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const isSameSession = () =>
                endSessionCount === sessionAtStart &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
            if (!isSameSession() || !currentApi) return;
            const noteActivity = readProp(currentApi, "noteActivity");
            if (isSameSession() && typeof noteActivity === "function") {
                runCleanupStep(
                    "note page activity",
                    () => {
                        noteActivity.call(currentApi);
                    },
                    isSameSession
                );
            }
        };
        for (const type of ["pointerdown", "keydown", "wheel"]) {
            addElementListener(doc, type, notePageActivity, {
                capture: true,
                passive: true,
            });
        }
    }

    const showAutoplayBlocked = () => {
        AppUI.showModal(
            "The browser blocked audio and video playback. Press play on the avatar video to start it."
        );
    };
    const liveVideoOutputManager = AppState.liveVideoOutputManager;
    if (liveVideoOutputManager) {
        liveVideoOutputManager.onAutoplayBlocked = showAutoplayBlocked;
        liveVideoOutputManager.onPlaybackError = (message) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const isSameSession = () =>
                endSessionCount === sessionAtStart &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            runCleanupStep("report playback error in chat", () => newErrorMessage(message), isSameSession);
        };
        liveVideoOutputManager.onRecordingLimit = (message) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const isSameSession = () =>
                endSessionCount === sessionAtStart &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            runCleanupStep("report recording limit in chat", () => newSystemMessage(message), isSameSession);
        };
    }
    const liveAudioOutputManager = AppState.liveAudioOutputManager;
    if (liveAudioOutputManager) {
        liveAudioOutputManager.onPlayerError = (message) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const isSameSession = () =>
                endSessionCount === sessionAtStart &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            if (AppUI.isHidden("disconnected") && isSameSession()) {
                runCleanupStep("report audio player error in chat", () => newErrorMessage(message), isSameSession);
            }
        };
    }
    const webRtcManager = api?.webRtcManager;
    if (webRtcManager) {
        webRtcManager.onAutoplayBlocked = showAutoplayBlocked;
        webRtcManager.onMicrophoneEnded = () => microphoneEnded();
    }

    /** @type {HTMLElement | null} */
    let micLevelBar = null;
    if (doc) {
        try {
            const getElementById = doc.getElementById;
            if (typeof getElementById === "function") {
                micLevelBar = getElementById.call(doc, "micLevelBar");
            }
        } catch {
            // Ignore throwing getElementById in non-browser hosts.
        }
    }
    const micLevelMeter = AppState.micLevelMeter;
    if (micLevelMeter) {
        let levelGeneration = 0;
        micLevelMeter.onLevel = (level) => {
            if (!micLevelBar || typeof level !== "number" || !Number.isFinite(level)) return;
            const levelGen = ++levelGeneration;
            const sessionAtStart = endSessionCount;
            const resumeAtStart = resumeAttempt;
            const micRecord = snapshotAttempt("micAttempt");
            const hasScalarOwnership = () =>
                levelGeneration === levelGen &&
                endSessionCount === sessionAtStart &&
                resumeAttempt === resumeAtStart;
            const isStillOwned = () =>
                hasScalarOwnership() &&
                !isAttemptRecordSuperseded("micAttempt", micRecord) &&
                hasScalarOwnership();
            if (!isStillOwned()) return;
            const clamped = Math.min(1, Math.max(0, level));
            try {
                const style = micLevelBar.style;
                if (!isStillOwned()) return;
                if (style) {
                    style.transform = `scaleY(${clamped.toFixed(3)})`;
                }
            } catch (error) {
                if (isStillOwned()) {
                    errorScriptQuietly("Failed to update microphone level indicator:", error);
                }
            }
        };
    }

    const liveAudioInputManager = AppState.liveAudioInputManager;
    if (liveAudioInputManager) {
        liveAudioInputManager.onNewAudioRecordingChunk = (audioData) => {
            const sessionAtStart = endSessionCount;
            const resumeAtStart = resumeAttempt;
            const streamEndAtStart = audioStreamEndCount;
            const micRecord = snapshotAttempt("micAttempt");
            const hasScalarOwnership = () =>
                endSessionCount === sessionAtStart &&
                resumeAttempt === resumeAtStart &&
                audioStreamEndCount === streamEndAtStart;
            const isStillOwned = () =>
                hasScalarOwnership() &&
                !isAttemptRecordSuperseded("micAttempt", micRecord) &&
                hasScalarOwnership();
            if (!isStillOwned()) return;
            const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
            if (!isStillOwned() || !currentApi) return;
            const sendAudioMessage = readProp(currentApi, "sendAudioMessage");
            if (!isStillOwned() || typeof sendAudioMessage !== "function") return;
            let sent = false;
            runCleanupStep(
                "send audio chunk",
                () => {
                    sent = Boolean(sendAudioMessage.call(currentApi, audioData));
                },
                isStillOwned
            );
            if (!sent || !isStillOwned()) return;
            if (!readProp(currentApi, "isSetupComplete") || !isStillOwned()) return;
            if (isWebRtcTransport(currentApi) || !isStillOwned()) return;
            writeAppStateWithFallback("wsAudioStreamActive", true, "set wsAudioStreamActive", isStillOwned);
        };
        liveAudioInputManager.onMicrophoneEnded = () => microphoneEnded();
        liveAudioInputManager.onMicrophoneFailed = () => microphoneEnded(MIC_FAILED_MESSAGE);
    }

    const liveVideoManager = AppState.liveVideoManager;
    let videoElement = null;
    try {
        videoElement = liveVideoManager ? liveVideoManager.previewVideoElement : null;
    } catch (error) {
        warnScriptQuietly("Could not access preview video element:", error);
    }
    // Covers both camera and screen sharing, which share this element.
    addElementListener(videoElement, "loadedmetadata", () => AppUI.setHidden("previewPlaceholder", true));
    addElementListener(videoElement, "emptied", () => AppUI.setHidden("previewPlaceholder", false));

    /**
     * @param {string} label
     * @param {string} b64Image
     */
    const sendVideoFrame = (label, b64Image) => {
        const sessionAtStart = endSessionCount;
        const connectAtStart = connectAttempt;
        const resumeAtStart = resumeAttempt;
        const videoRecord = snapshotAttempt("videoAttempt");
        const hasScalarOwnership = () =>
            endSessionCount === sessionAtStart &&
            connectAttempt === connectAtStart &&
            resumeAttempt === resumeAtStart;
        const isStillOwned = () =>
            hasScalarOwnership() &&
            !isAttemptRecordSuperseded("videoAttempt", videoRecord) &&
            hasScalarOwnership();
        if (!isStillOwned()) return;
        const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
        if (!isStillOwned() || !currentApi) return;
        const sendImageMessage = readProp(currentApi, "sendImageMessage");
        if (!isStillOwned() || typeof sendImageMessage !== "function") return;
        runCleanupStep(
            label,
            () => {
                sendImageMessage.call(currentApi, b64Image);
            },
            isStillOwned
        );
    };

    if (liveVideoManager) {
        liveVideoManager.onNewFrame = (b64Image) => sendVideoFrame("send camera frame", b64Image);
        liveVideoManager.onEnded = (track) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const modalOpenAtStart = modalOpenAttemptCount;
            const dialogGenAtStart = showModalGeneration;
            const expectedStopToken = stopVideoTrackCallCount + 1;
            const hasStopScalarOwnership = () =>
                endSessionCount === sessionAtStart &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart &&
                stopVideoTrackCallCount === expectedStopToken;
            runCleanupStep(
                "stopSendingVideoTrack",
                () => stopSendingVideoTrack(track, "camera"),
                () =>
                    endSessionCount === sessionAtStart &&
                    connectAttempt === connectAtStart &&
                    resumeAttempt === resumeAtStart &&
                    stopVideoTrackCallCount <= expectedStopToken
            );
            const stopOwnership = lastStopVideoTrackOwnership;
            if (
                !hasStopScalarOwnership() ||
                !stopOwnership ||
                stopOwnership.token !== expectedStopToken ||
                isAttemptRecordSuperseded("videoAttempt", stopOwnership.videoRecord) ||
                !hasStopScalarOwnership()
            ) {
                return;
            }
            const videoRecord = stopOwnership.videoRecord;
            const isStopOwned = () =>
                hasStopScalarOwnership() &&
                !isAttemptRecordSuperseded("videoAttempt", videoRecord) &&
                hasStopScalarOwnership();
            runCleanupStep("showCameraState", () => showCameraState(false), isStopOwned);
            if (
                !hasStopScalarOwnership() ||
                isAttemptRecordSuperseded("videoAttempt", videoRecord) ||
                !hasStopScalarOwnership() ||
                modalOpenAttemptCount !== modalOpenAtStart ||
                showModalGeneration !== dialogGenAtStart
            ) {
                return;
            }
            AppUI.showModal(CAMERA_ENDED_MESSAGE);
        };
    }

    const liveScreenManager = AppState.liveScreenManager;
    if (liveScreenManager) {
        liveScreenManager.onNewFrame = (b64Image) => sendVideoFrame("send screen frame", b64Image);
        // The user ended the share with the browser's "Stop sharing" button.
        liveScreenManager.onEnded = (track) => {
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const expectedStopToken = stopVideoTrackCallCount + 1;
            runCleanupStep(
                "stopSendingVideoTrack",
                () => stopSendingVideoTrack(track, "screen"),
                () =>
                    endSessionCount === sessionAtStart &&
                    connectAttempt === connectAtStart &&
                    resumeAttempt === resumeAtStart &&
                    stopVideoTrackCallCount <= expectedStopToken
            );
        };
    }
}

initApplicationManagers();

// --- Settings Persistence ---
// Fields restored on reload, kept in localStorage (not cookies, which went to
// the server with every request).
const PERSISTED_FIELDS = [
    "transportMode",
    "location",
    "envApiHost",
    "liveApiModel",
    "voiceName",
    "voiceLocale",
    "systemInstructions",
];
const PERSISTED_CHECKBOXES = [
    "enableGoogleSearch",
    "enableAvatarMode",
    "inputTranscript",
    "outputTranscript",
];
const SETTINGS_KEY = "liveapi-demo-settings";

/**
 * @param {() => boolean} [isStillOwned]
 * @returns {Record<string, unknown>}
 */
function loadSavedSettings(isStillOwned) {
    /** @type {Record<string, unknown>} */
    let saved = {};
    if (isStillOwned && !isStillOwned()) return saved;
    try {
        const storage = globalThis.localStorage;
        if (isStillOwned && !isStillOwned()) return saved;
        const getItem = storage ? storage.getItem : null;
        if (isStillOwned && !isStillOwned()) return saved;
        if (storage && typeof getItem === "function") {
            const raw = getItem.call(storage, SETTINGS_KEY);
            if (isStillOwned && !isStillOwned()) return saved;
            const parsed = JSON.parse(raw ?? "null");
            if (isStillOwned && !isStillOwned()) return saved;
            if (isNonArrayObject(parsed)) {
                saved = parsed;
            }
        }
    } catch {
        // Missing or corrupt; start from the page defaults.
        if (isStillOwned && !isStillOwned()) return saved;
    }
    if (isStillOwned && !isStillOwned()) return saved;
    // One-time migration from the cookies earlier versions used.
    /** @type {Document | null | undefined} */
    let doc = null;
    let cookies = "";
    try {
        doc = globalThis.document;
        if (isStillOwned && !isStillOwned()) return saved;
        const raw = doc ? doc.cookie : "";
        if (isStillOwned && !isStillOwned()) return saved;
        if (typeof raw === "string") cookies = raw;
    } catch {
        // Cookies disabled or sandboxed document; keep localStorage/default values.
        if (isStillOwned && !isStillOwned()) return saved;
    }
    if (isStillOwned && !isStillOwned()) return saved;
    if (cookies) {
        for (const id of ["systemInstructions", "location"]) {
            if (isStillOwned && !isStillOwned()) return saved;
            const match = cookies.match(new RegExp(`(?:^|;\\s*)CookieJar_${id}=([^;]*)`));
            if (match) {
                try {
                    if (saved[id] === undefined) saved[id] = decodeURIComponent(match[1]);
                } catch {
                    // Not percent-encoded by us (any app on this host can set it); drop it.
                }
                if (isStillOwned && !isStillOwned()) return saved;
                if (doc) {
                    try {
                        doc.cookie = `CookieJar_${id}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
                    } catch {
                        // Cookie writes blocked; continue migrating any remaining cookies.
                    }
                    if (isStillOwned && !isStillOwned()) return saved;
                }
            }
        }
    }
    return saved;
}

let saveSettingsGeneration = 0;
let restoreSettingsGeneration = 0;

function saveSettings() {
    const saveGen = ++saveSettingsGeneration;
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        saveSettingsGeneration === saveGen && restoreSettingsGeneration === restoreAtStart;
    const settings = {};
    for (const id of PERSISTED_FIELDS) {
        if (!isStillOwned()) return;
        const element = AppUI.getControl(id);
        if (!isStillOwned()) return;
        if (!element) continue;
        try {
            const value = element.value;
            if (!isStillOwned()) return;
            if (typeof value === "string") settings[id] = value;
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly(`Could not read setting "${id}":`, error);
        }
    }
    for (const id of PERSISTED_CHECKBOXES) {
        if (!isStillOwned()) return;
        const element = AppUI.getControl(id);
        if (!isStillOwned()) return;
        if (!element) continue;
        try {
            const checked = element.checked;
            if (!isStillOwned()) return;
            if (typeof checked === "boolean") settings[id] = checked;
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly(`Could not read setting "${id}":`, error);
        }
    }
    if (!isStillOwned()) return;
    try {
        const modality = getSelectedResponseModality(isStillOwned);
        if (!isStillOwned()) return;
        settings.responseModality = modality;
    } catch (error) {
        if (!isStillOwned()) return;
        warnScriptQuietly("Could not read response modality:", error);
    }
    // Kept apart from transportMode, which a WebSocket-only environment overrides.
    if (!isStillOwned()) return;
    try {
        const preferredTransport = AppStateFallback.preferredTransport.active
            ? AppStateFallback.preferredTransport.value
            : AppState.preferredTransport;
        if (!isStillOwned()) return;
        if (typeof preferredTransport === "string" && preferredTransport) {
            settings.preferredTransport = preferredTransport;
        }
    } catch (error) {
        if (!isStillOwned()) return;
        warnScriptQuietly("Could not read preferred transport:", error);
    }
    if (!isStillOwned()) return;
    try {
        const storage = globalThis.localStorage;
        if (!isStillOwned()) return;
        const setItem = storage ? storage.setItem : null;
        if (!isStillOwned()) return;
        if (storage && typeof setItem === "function") {
            const serialized = JSON.stringify(settings);
            if (!isStillOwned()) return;
            setItem.call(storage, SETTINGS_KEY, serialized);
        }
    } catch (error) {
        if (!isStillOwned()) return;
        warnScriptQuietly("Could not save settings:", error);
    }
}

async function restoreSettings() {
    const restoreGen = ++restoreSettingsGeneration;
    const isStillOwned = () => restoreSettingsGeneration === restoreGen;
    const saved = loadSavedSettings(isStillOwned);
    if (!isStillOwned()) return;
    /** @type {CustomElementRegistry | null} */
    let registry = null;
    /** @type {((name: string) => Promise<unknown>) | null} */
    let whenDefined = null;
    try {
        const candidate = globalThis.customElements;
        if (!isStillOwned()) return;
        if (candidate) {
            const fn = candidate.whenDefined;
            if (!isStillOwned()) return;
            if (typeof fn === "function") {
                registry = candidate;
                whenDefined = fn;
            }
        }
    } catch (error) {
        if (!isStillOwned()) return;
        warnScriptQuietly("Could not inspect customElements:", error);
    }
    if (!isStillOwned()) return;
    if (registry && whenDefined) {
        const activeRegistry = registry;
        const activeWhenDefined = whenDefined;
        await Promise.all(
            ["md-outlined-select", "md-outlined-text-field", "md-checkbox", "md-radio"].map(async (name) => {
                if (!isStillOwned()) return;
                let defined;
                try {
                    defined = activeWhenDefined.call(activeRegistry, name);
                    await awaitOwnedValue(defined, isStillOwned);
                } catch (error) {
                    const supersededBeforeSuppress = !isStillOwned();
                    suppressScriptNativePromiseRejection(defined);
                    if (supersededBeforeSuppress || !isStillOwned()) return;
                    warnScriptQuietly(`Waiting for custom element "${name}" failed:`, error);
                }
            })
        );
        if (!isStillOwned()) return;
    }
    for (const id of PERSISTED_CHECKBOXES) {
        if (!isStillOwned()) return;
        const element = AppUI.getControl(id);
        if (!isStillOwned()) return;
        if (!element) continue;
        try {
            const value = saved[id];
            if (!isStillOwned()) return;
            if (typeof value === "boolean") element.checked = value;
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly(`Could not restore setting "${id}":`, error);
        }
        if (!isStillOwned()) return;
        try {
            const addListener = element.addEventListener;
            if (!isStillOwned()) return;
            if (typeof addListener === "function") {
                addListener.call(element, "change", saveSettings);
            }
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly(`Could not listen for changes on "${id}":`, error);
        }
        if (!isStillOwned()) return;
    }
    const radios = [...getResponseModalityRadios(isStillOwned)];
    if (!isStillOwned()) return;
    // An unknown saved value would leave every radio unchecked.
    /** @type {string | null} */
    let savedModality = null;
    try {
        const rawModality = saved.responseModality;
        if (!isStillOwned()) return;
        if (typeof rawModality === "string" && rawModality) {
            savedModality = rawModality;
        }
    } catch (error) {
        if (!isStillOwned()) return;
        warnScriptQuietly('Could not restore setting "responseModality":', error);
    }
    if (!isStillOwned()) return;
    const unreadableRadio = Symbol("unreadable-radio");
    /** @type {unknown[]} */
    const radioValues = [];
    if (savedModality !== null) {
        for (const radio of radios) {
            if (!isStillOwned()) return;
            try {
                radioValues.push(radio.value);
            } catch (error) {
                if (!isStillOwned()) return;
                warnScriptQuietly("Could not read responseModality radio value:", error);
                radioValues.push(unreadableRadio);
            }
            if (!isStillOwned()) return;
        }
    }
    const restoreModality = savedModality !== null && radioValues.includes(savedModality);
    for (let i = 0; i < radios.length; i++) {
        if (!isStillOwned()) return;
        const radio = radios[i];
        if (restoreModality && radioValues[i] !== unreadableRadio) {
            try {
                radio.checked = radioValues[i] === savedModality;
            } catch (error) {
                if (!isStillOwned()) return;
                warnScriptQuietly('Could not restore setting "responseModality":', error);
            }
            if (!isStillOwned()) return;
        }
        try {
            const addListener = radio.addEventListener;
            if (!isStillOwned()) return;
            if (typeof addListener === "function") {
                addListener.call(radio, "change", saveSettings);
            }
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly('Could not listen for changes on "responseModality":', error);
        }
        if (!isStillOwned()) return;
    }
    toggleAvatarMode(); // Apply the restored avatar-mode layout.
    if (!isStillOwned()) return;
    for (const id of PERSISTED_FIELDS) {
        if (!isStillOwned()) return;
        const element = AppUI.getControl(id);
        if (!isStillOwned()) return;
        if (!element) continue;
        let updateComplete;
        try {
            updateComplete = element.updateComplete;
            await awaitOwnedValue(updateComplete, isStillOwned);
            if (!isStillOwned()) return;
            const value = saved[id];
            if (!isStillOwned()) return;
            // Skip choices the page no longer offers, e.g. a retired model.
            if (typeof value === "string" && offersValue(element, value, isStillOwned)) {
                if (!isStillOwned()) return;
                element.value = value;
            }
        } catch (error) {
            const supersededBeforeSuppress = !isStillOwned();
            suppressScriptNativePromiseRejection(updateComplete);
            if (supersededBeforeSuppress || !isStillOwned()) return;
            warnScriptQuietly(`Could not restore setting "${id}":`, error);
        }
        if (!isStillOwned()) return;
        try {
            const addListener = element.addEventListener;
            if (!isStillOwned()) return;
            if (typeof addListener === "function") {
                addListener.call(element, "input", saveSettings);
                if (!isStillOwned()) return;
                addListener.call(element, "change", saveSettings);
            }
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly(`Could not listen for changes on "${id}":`, error);
        }
        if (!isStillOwned()) return;
    }
    // The default or restored transport counts as the user's choice, so leaving
    // a WebSocket-only environment returns to it without a change event.
    const transportSelect = AppUI.getControl("transportMode");
    if (!isStillOwned()) return;
    if (transportSelect) {
        try {
            const preferred = saved.preferredTransport;
            if (!isStillOwned()) return;
            const rawTransport = transportSelect.value;
            if (!isStillOwned()) return;
            const currentTransport = typeof rawTransport === "string" ? rawTransport : "";
            const hasPreferred =
                typeof preferred === "string" && offersValue(transportSelect, preferred, isStillOwned);
            if (!isStillOwned()) return;
            const nextPreferred = hasPreferred ? preferred : currentTransport;
            writeAppStateWithFallback(
                "preferredTransport",
                nextPreferred,
                'restore setting "preferredTransport"',
                isStillOwned
            );
        } catch (error) {
            if (!isStillOwned()) return;
            warnScriptQuietly('Could not restore setting "preferredTransport":', error);
        }
        if (!isStillOwned()) return;
    }
    const restoredEnv = AppUI.getValue("envApiHost");
    if (!isStillOwned()) return;
    if (isWebSocketOnlyEnvironment(restoredEnv)) {
        syncTransportForEnvironment(restoredEnv);
        if (!isStillOwned()) return;
    }
    saveSettings();
}

/**
 * True if `element` accepts `value`: any value for a text field, a listed one for a select.
 * @param {FormControl} element
 * @param {string} value
 * @param {() => boolean} [isStillOwned]
 */
function offersValue(element, value, isStillOwned) {
    if (isStillOwned && !isStillOwned()) return false;
    if (!element || typeof element !== "object") return false;
    let options;
    try {
        options = element.options;
    } catch {
        return false;
    }
    if (isStillOwned && !isStillOwned()) return false;
    if (!options) return true;
    try {
        const iterator = options[Symbol.iterator];
        if (isStillOwned && !isStillOwned()) return false;
        if (typeof iterator !== "function") return false;
        const iter = iterator.call(options);
        if (isStillOwned && !isStillOwned()) return false;
        if (!iter || typeof iter !== "object") return false;
        const next = iter.next;
        if (isStillOwned && !isStillOwned()) return false;
        if (typeof next !== "function") return false;
        while (true) {
            if (isStillOwned && !isStillOwned()) return false;
            const step = next.call(iter);
            if (isStillOwned && !isStillOwned()) return false;
            if (!step || typeof step !== "object") break;
            const done = step.done;
            if (isStillOwned && !isStillOwned()) return false;
            if (done) break;
            const option = step.value;
            if (isStillOwned && !isStillOwned()) return false;
            try {
                if (option && typeof option === "object") {
                    const optionValue = option.value;
                    if (isStillOwned && !isStillOwned()) return false;
                    if (optionValue === value) {
                        return true;
                    }
                }
            } catch {
                // Skip unreadable option entries.
                if (isStillOwned && !isStillOwned()) return false;
            }
        }
    } catch {
        return false;
    }
    return false;
}

// Plain http from another machine (the server run with --host=0.0.0.0 and
// opened at its LAN address) isn't a secure context: browsers hide the
// microphone, camera and screen APIs and the AudioWorklet that plays audio.
const INSECURE_PAGE_REASON = "browsers allow it only on pages opened over HTTPS or at http://localhost";
const INSECURE_PAGE_MESSAGE =
    "This page was opened over plain http from another machine, so the browser blocks the microphone, " +
    "camera, screen sharing, and audio playback. Open it over HTTPS, or at http://localhost on the " +
    "server's machine (for example through ssh -L 8080:localhost:8080 <server>).";

/** @returns {boolean} */
function isInsecureContext() {
    try {
        const win = globalThis.window;
        return Boolean(win) && win.isSecureContext === false;
    } catch {
        return false;
    }
}

// --- Page Load Event Initialization ---
window.addEventListener("load", () => {
    logScriptQuietly("Hello Gemini Realtime Demo!");

    if (isInsecureContext()) {
        const modalOpenAtStart = modalOpenAttemptCount;
        const dialogGenAtStart = showModalGeneration;
        const modalStateAtStart = modalStateChangeCount;
        let insecureNoticeSuperseded = false;
        const isInsecureNoticeOwned = () => {
            if (insecureNoticeSuperseded) return false;
            const owned =
                modalOpenAttemptCount === modalOpenAtStart &&
                showModalGeneration === dialogGenAtStart &&
                modalStateChangeCount === modalStateAtStart;
            if (!owned) {
                insecureNoticeSuperseded = true;
            }
            return owned;
        };
        const showInsecureNotice = () => {
            if (!isInsecureNoticeOwned()) return;
            try {
                const showModal = AppUI.showModal;
                if (!isInsecureNoticeOwned() || typeof showModal !== "function") return;
                showModal.call(AppUI, INSECURE_PAGE_MESSAGE);
            } catch (error) {
                if (isInsecureNoticeOwned()) {
                    warnScriptQuietly("Could not show insecure-context notice:", error);
                }
            }
        };
        let waitingForDialog = false;
        let defined;
        try {
            const registry = globalThis.customElements;
            if (registry && isInsecureNoticeOwned()) {
                const whenDefined = registry.whenDefined;
                if (typeof whenDefined === "function" && isInsecureNoticeOwned()) {
                    defined = whenDefined.call(registry, "md-dialog");
                    if (defined && (typeof defined === "object" || typeof defined === "function")) {
                        if (!isInsecureNoticeOwned()) {
                            suppressScriptNativePromiseRejection(defined);
                            waitingForDialog = true;
                        } else {
                            const then = /** @type {{then?: unknown}} */ (defined).then;
                            if (!isInsecureNoticeOwned()) {
                                suppressScriptNativePromiseRejection(defined);
                                waitingForDialog = true;
                            } else if (typeof then === "function") {
                                waitingForDialog = true;
                                const isNativeThen =
                                    then === Promise.prototype.then ||
                                    isCrossRealmNativeScriptPromiseThen(defined, then);
                                new Promise((resolve, reject) => {
                                    if (isNativeThen) {
                                        /** @type {unknown} */
                                        let attachError;
                                        let hasAttachError = false;
                                        if (
                                            attachScriptNativePromiseHandlers(
                                                defined,
                                                () => resolve(undefined),
                                                reject,
                                                {
                                                    shouldRetry: isInsecureNoticeOwned,
                                                    onAfterAttach: isInsecureNoticeOwned,
                                                    onError: (error) => {
                                                        hasAttachError = true;
                                                        attachError = error;
                                                    },
                                                }
                                            )
                                        ) {
                                            return;
                                        }
                                        suppressScriptNativePromiseRejection(defined, isInsecureNoticeOwned);
                                        if (!isInsecureNoticeOwned()) {
                                            resolve(undefined);
                                            return;
                                        }
                                        reject(
                                            hasAttachError
                                                ? attachError
                                                : new TypeError("Failed to attach Promise handlers")
                                        );
                                        return;
                                    }
                                    try {
                                        const chained = then.call(defined, () => resolve(undefined), reject);
                                        suppressScriptNativePromiseRejection(defined, isInsecureNoticeOwned);
                                        if (chained !== defined) {
                                            suppressScriptNativePromiseRejection(chained, isInsecureNoticeOwned);
                                        }
                                    } catch (error) {
                                        suppressScriptNativePromiseRejection(defined, isInsecureNoticeOwned);
                                        reject(error);
                                    }
                                })
                                    .then(showInsecureNotice)
                                    .catch((error) => {
                                        if (isInsecureNoticeOwned()) {
                                            warnScriptQuietly("Could not wait for md-dialog:", error);
                                        }
                                    });
                            } else {
                                /** @type {((value: undefined) => void) | undefined} */
                                let resolveNative;
                                /** @type {((error: unknown) => void) | undefined} */
                                let rejectNative;
                                const nativePromise = new Promise((resolve, reject) => {
                                    resolveNative = resolve;
                                    rejectNative = reject;
                                });
                                if (
                                    attachScriptNativePromiseHandlers(
                                        defined,
                                        () => resolveNative && resolveNative(undefined),
                                        (error) => rejectNative && rejectNative(error),
                                        {
                                            shouldRetry: isInsecureNoticeOwned,
                                            onAfterAttach: isInsecureNoticeOwned,
                                        }
                                    )
                                ) {
                                    waitingForDialog = true;
                                } else {
                                    // Non-Promise object or hostile constructor: suppress any rejected native
                                    // Promise and show notice synchronously below.
                                    suppressScriptNativePromiseRejection(defined, isInsecureNoticeOwned);
                                }
                                if (waitingForDialog) {
                                    nativePromise
                                        .then(showInsecureNotice)
                                        .catch((error) => {
                                            if (isInsecureNoticeOwned()) {
                                                warnScriptQuietly("Could not wait for md-dialog:", error);
                                            }
                                        });
                                }
                            }
                        }
                    }
                }
            }
        } catch (error) {
            suppressScriptNativePromiseRejection(defined, isInsecureNoticeOwned);
            if (isInsecureNoticeOwned()) {
                warnScriptQuietly("Could not wait for md-dialog:", error);
            }
        }
        if (!waitingForDialog) {
            showInsecureNotice();
        }
    }

    initDOMEventListeners();
    restoreSettings().catch((error) => warnScriptQuietly("Could not restore settings:", error));
    refreshDeviceListsSafely();
    try {
        const nav = globalThis.navigator;
        const mediaDevices = nav && nav.mediaDevices;
        const addListener = mediaDevices && mediaDevices.addEventListener;
        if (typeof addListener === "function") {
            addListener.call(mediaDevices, "devicechange", refreshDeviceListsSafely);
        }
    } catch (error) {
        warnScriptQuietly("Could not listen for media device changes:", error);
    }
    toggleAvatarMode();
});

// --- DOM Event Listeners Setup ---
/**
 * @param {any} element
 * @param {string} type
 * @param {any} handler
 * @param {boolean | AddEventListenerOptions} [options]
 */
function addElementListener(element, type, handler, options) {
    if (!element) return;
    try {
        const addListener = element.addEventListener;
        if (typeof addListener === "function") {
            if (options === undefined) {
                addListener.call(element, type, handler);
            } else {
                addListener.call(element, type, handler, options);
            }
        }
    } catch (error) {
        warnScriptQuietly(`Could not register ${typeof type === "string" ? type : "event"} listener:`, error);
    }
}

let audioIntervalChangeGeneration = 0;
let videoIntervalChangeGeneration = 0;
let s2stChangeGeneration = 0;
let textMessageEnterGeneration = 0;

function initDOMEventListeners() {
    // index.html has no inline on* handlers: the Content-Security-Policy
    // (backend/main.py) blocks them.
    const clickToOpen = (inputId) => () => {
        const input = AppUI.getElement(inputId);
        if (!input) return;
        try {
            const click = input.click;
            if (typeof click === "function") {
                click.call(input);
            }
        } catch (error) {
            warnScriptQuietly(`Could not open file picker for #${inputId}:`, error);
        }
    };
    /** @type {[string, string, (event: any) => void][]} */
    const listeners = [
        ["#cameraSource", "change", newCameraSelected],
        ["#audioSource", "change", newMicSelected],
        ["#micBtn md-filled-icon-button", "click", micBtnClick],
        ["#micOffBtn md-filled-icon-button", "click", micOffBtnClick],
        ["#cameraBtn md-filled-icon-button", "click", cameraBtnClick],
        ["#cameraOffBtn md-filled-icon-button", "click", cameraOffBtnClick],
        ["#turnBtn", "click", turnBtnClick],
        ["#screenBtn md-filled-icon-button", "click", screenShareBtnClick],
        ["#sendMessageBtn", "click", newUserMessage],
        ["#connectBtn", "click", connectBtnClick],
        ["#disconnectBtn", "click", disconnectBtnClick],
        ["#audioUploadBtn", "click", clickToOpen("audioFileInput")],
        ["#fcUploadBtn", "click", clickToOpen("fcFileInput")],
        ["#fcRemove", "click", removeFunctionDeclarations],
        ["#toolBehavior", "change", toggleSchedulingDisable],
        ["#enableAvatarMode", "change", toggleAvatarMode],
        ["#avatarUploadBtn", "click", clickToOpen("avatarFileInput")],
        ["#avatarSampleLink", "click", useSampleAvatar],
        ["#avatarStockLink", "click", useStockAvatar],
        [
            "#audioInterval",
            "change",
            (event) => {
                const changeGen = ++audioIntervalChangeGeneration;
                const restoreAtStart = restoreSettingsGeneration;
                try {
                    const target = event && event.target;
                    if (
                        audioIntervalChangeGeneration !== changeGen ||
                        restoreSettingsGeneration !== restoreAtStart
                    ) {
                        return;
                    }
                    showIntervalUsed(target, AUDIO_INTERVAL_MS);
                } catch {
                    // Ignore hostile or partial change events.
                }
            },
        ],
        [
            "#videoInterval",
            "change",
            (event) => {
                const changeGen = ++videoIntervalChangeGeneration;
                const restoreAtStart = restoreSettingsGeneration;
                try {
                    const target = event && event.target;
                    if (
                        videoIntervalChangeGeneration !== changeGen ||
                        restoreSettingsGeneration !== restoreAtStart
                    ) {
                        return;
                    }
                    showIntervalUsed(target, VIDEO_INTERVAL_MS);
                } catch {
                    // Ignore hostile or partial change events.
                }
            },
        ],
        [
            "#enableS2ST",
            "change",
            (event) => {
                const changeGen = ++s2stChangeGeneration;
                const restoreAtStart = restoreSettingsGeneration;
                const isStillOwned = () =>
                    s2stChangeGeneration === changeGen && restoreSettingsGeneration === restoreAtStart;
                try {
                    const target = event && event.target;
                    if (!isStillOwned()) return;
                    const checked = Boolean(target && target.checked);
                    if (!isStillOwned()) return;
                    AppUI.setSelectDisabled("s2stTargetLanguage", !checked, isStillOwned);
                } catch {
                    // Ignore hostile or partial change events.
                }
            },
        ],
    ];
    /** @type {Document | null} */
    let doc = null;
    /** @type {((selectors: string) => Element | null) | null} */
    let querySelector = null;
    try {
        const candidateDoc = globalThis.document;
        if (candidateDoc) {
            doc = candidateDoc;
            const candidate = doc.querySelector;
            if (typeof candidate === "function") {
                querySelector = candidate;
            }
        }
    } catch (error) {
        warnScriptQuietly("Could not access document.querySelector:", error);
    }
    if (doc && querySelector) {
        for (const [selector, type, handler] of listeners) {
            let element;
            try {
                element = querySelector.call(doc, selector);
            } catch (error) {
                warnScriptQuietly(`Could not query ${selector}:`, error);
                continue;
            }
            if (element) {
                addElementListener(element, type, handler);
            } else {
                warnScriptQuietly(`No element for ${selector}`);
            }
        }
    }

    addElementListener(AppUI.getElement("audioFileInput"), "change", handleAudioFileInputChange);
    addElementListener(AppUI.getElement("fcFileInput"), "change", handleFcFileInputChange);
    addElementListener(AppUI.getElement("avatarFileInput"), "change", handleAvatarFileInputChange);
    addElementListener(AppUI.getElement("createVoiceBtn"), "click", openModal);
    addElementListener(AppUI.getElement("closeModalBtn"), "click", closeModal);

    const brandedVoiceModal = AppUI.getElement("brandedVoiceModal");
    if (brandedVoiceModal) {
        // A click on the backdrop closes the dialog only if the press and the
        // release were both on it: a drag between the dialog and the backdrop
        // (selecting the voice name, say) sends its click to their common
        // ancestor, the backdrop, and must not cancel a recording.
        let pressOnBackdrop = false;
        let releaseOnBackdrop = false;
        let pressModalGen = 0;
        let pressModalOpenAttempt = 0;
        let releaseModalGen = 0;
        let releaseModalOpenAttempt = 0;
        let backdropPointerGen = 0;
        addElementListener(brandedVoiceModal, "pointerdown", (event) => {
            const eventGen = ++backdropPointerGen;
            const modalGenAtStart = modalStateChangeCount;
            const modalOpenAtStart = modalOpenAttemptCount;
            let onBackdrop;
            try {
                onBackdrop = Boolean(event && event.target === brandedVoiceModal);
            } catch {
                onBackdrop = false;
            }
            if (backdropPointerGen !== eventGen) return;
            if (modalStateChangeCount !== modalGenAtStart || modalOpenAttemptCount !== modalOpenAtStart) {
                pressOnBackdrop = releaseOnBackdrop = false;
                return;
            }
            pressOnBackdrop = onBackdrop;
            releaseOnBackdrop = false;
            pressModalGen = modalGenAtStart;
            pressModalOpenAttempt = modalOpenAtStart;
        });
        addElementListener(brandedVoiceModal, "pointerup", (event) => {
            const eventGen = ++backdropPointerGen;
            const modalGenAtStart = modalStateChangeCount;
            const modalOpenAtStart = modalOpenAttemptCount;
            let onBackdrop;
            try {
                onBackdrop = Boolean(event && event.target === brandedVoiceModal);
            } catch {
                onBackdrop = false;
            }
            if (backdropPointerGen !== eventGen) return;
            if (
                modalStateChangeCount !== modalGenAtStart ||
                modalOpenAttemptCount !== modalOpenAtStart ||
                !pressOnBackdrop ||
                pressModalGen !== modalGenAtStart ||
                pressModalOpenAttempt !== modalOpenAtStart
            ) {
                releaseOnBackdrop = false;
                return;
            }
            releaseOnBackdrop = onBackdrop;
            releaseModalGen = modalGenAtStart;
            releaseModalOpenAttempt = modalOpenAtStart;
        });
        addElementListener(brandedVoiceModal, "click", (event) => {
            const eventGen = ++backdropPointerGen;
            const modalGenAtStart = modalStateChangeCount;
            const modalOpenAtStart = modalOpenAttemptCount;
            const takeTokenAtStart = recordingTakeToken;
            const abandonCountAtStart = recordingAbandonCount;
            const recordingRecord = snapshotAttempt("recordingAttempt");
            const isSameModalCounters = () =>
                backdropPointerGen === eventGen &&
                modalStateChangeCount === modalGenAtStart &&
                modalOpenAttemptCount === modalOpenAtStart &&
                recordingTakeToken === takeTokenAtStart &&
                recordingAbandonCount === abandonCountAtStart;
            const isStillSameModal = () =>
                isSameModalCounters() &&
                !isAttemptRecordSuperseded("recordingAttempt", recordingRecord) &&
                isSameModalCounters();
            if (!isStillSameModal()) {
                if (backdropPointerGen === eventGen) {
                    pressOnBackdrop = releaseOnBackdrop = false;
                }
                return;
            }
            const sameGesture =
                pressOnBackdrop &&
                releaseOnBackdrop &&
                pressModalGen === modalGenAtStart &&
                pressModalOpenAttempt === modalOpenAtStart &&
                releaseModalGen === modalGenAtStart &&
                releaseModalOpenAttempt === modalOpenAtStart;
            let close;
            try {
                close = Boolean(event && event.target === brandedVoiceModal && sameGesture);
            } catch {
                close = false;
            }
            if (backdropPointerGen === eventGen) {
                pressOnBackdrop = releaseOnBackdrop = false;
            }
            if (close && isStillSameModal()) closeModal();
        });
        // Escape in the message dialog on top of it doesn't reach here.
        addElementListener(brandedVoiceModal, "keydown", (event) => {
            const modalGenAtStart = modalStateChangeCount;
            const modalOpenAtStart = modalOpenAttemptCount;
            const takeTokenAtStart = recordingTakeToken;
            const abandonCountAtStart = recordingAbandonCount;
            const recordingRecord = snapshotAttempt("recordingAttempt");
            const isSameModalCounters = () =>
                modalStateChangeCount === modalGenAtStart &&
                modalOpenAttemptCount === modalOpenAtStart &&
                recordingTakeToken === takeTokenAtStart &&
                recordingAbandonCount === abandonCountAtStart;
            const isStillSameModal = () =>
                isSameModalCounters() &&
                !isAttemptRecordSuperseded("recordingAttempt", recordingRecord) &&
                isSameModalCounters();
            if (!isStillSameModal()) return;
            let isEscape;
            try {
                isEscape = Boolean(event && event.key === "Escape");
            } catch {
                return;
            }
            if (!isEscape || !isStillSameModal()) return;
            try {
                const preventDefault = event.preventDefault;
                if (!isStillSameModal()) return;
                if (typeof preventDefault === "function") preventDefault.call(event);
            } catch {
                // Ignore hostile or partial keydown events.
            }
            if (!isStillSameModal()) return;
            closeModal();
        });
    }

    addElementListener(AppUI.getElement("recordButton"), "click", handleRecordClick);

    const voiceDropdown = AppUI.getElement("voice-dropdown");
    if (voiceDropdown) {
        addElementListener(voiceDropdown, "change", () => {
            const selectionGenBefore = brandedVoiceSelectionGeneration;
            const hasScalarOwnership = () => brandedVoiceSelectionGeneration === selectionGenBefore;
            const voiceBump = bumpAttempt("voiceAttempt", "bump voiceAttempt", hasScalarOwnership); // A voice file still being read doesn't replace this choice.
            if (
                !hasScalarOwnership() ||
                isAttemptRecordSuperseded("voiceAttempt", voiceBump) ||
                !hasScalarOwnership()
            ) {
                return;
            }
            selectBrandedVoice();
        });
    }

    addElementListener(AppUI.getControl("envApiHost"), "change", handleEnvironmentChange);
    addElementListener(AppUI.getControl("liveApiModel"), "change", handleModelChange);

    const transportSelect = AppUI.getControl("transportMode");
    if (transportSelect) {
        addElementListener(transportSelect, "change", () => {
            const changeGen = ++transportChangeGeneration;
            const restoreAtStart = restoreSettingsGeneration;
            const syncAtStart = transportSyncGeneration;
            const isStillOwned = () =>
                transportChangeGeneration === changeGen &&
                restoreSettingsGeneration === restoreAtStart &&
                transportSyncGeneration === syncAtStart;
            const transport = AppUI.getValue("transportMode", "");
            if (!isStillOwned()) {
                return;
            }
            writeAppStateWithFallback("preferredTransport", transport, "set preferredTransport", isStillOwned);
        });
    }

    const textMessage = AppUI.getControl("text-message");
    if (textMessage) {
        addElementListener(textMessage, "keydown", (event) => {
            const enterGen = ++textMessageEnterGeneration;
            const userMsgGenAtStart = userMessageGeneration;
            const sessionAtStart = endSessionCount;
            const connectAtStart = connectAttempt;
            const resumeAtStart = resumeAttempt;
            const isSameContext = () =>
                textMessageEnterGeneration === enterGen &&
                userMessageGeneration === userMsgGenAtStart &&
                endSessionCount === sessionAtStart &&
                connectAttempt === connectAtStart &&
                resumeAttempt === resumeAtStart;
            const initialValueRead = tryReadProp(textMessage, "value");
            if (!isSameContext()) return;
            const isStillOwned = () => {
                if (!isSameContext()) return false;
                if (initialValueRead.ok) {
                    const currentValueRead = tryReadProp(textMessage, "value");
                    if (!isSameContext()) return false;
                    if (!currentValueRead.ok || currentValueRead.value !== initialValueRead.value) {
                        return false;
                    }
                }
                return true;
            };
            try {
                if (!event) return;
                const key = event.key;
                if (key !== "Enter" || !isStillOwned()) return;
                const shiftKey = event.shiftKey;
                if (shiftKey || !isStillOwned()) return;
                const isComposing = event.isComposing;
                if (isComposing || !isStillOwned()) return;
            } catch {
                return;
            }
            try {
                const preventDefault = event.preventDefault;
                if (!isStillOwned()) return;
                if (typeof preventDefault === "function") preventDefault.call(event);
            } catch {
                // Ignore hostile or partial keydown events.
            }
            if (!isStillOwned()) return;
            newUserMessage();
        });
    }

    initMetricsDisclosure();
}

let metricsOpenGeneration = 0;

/** Opens or closes the metrics panel and tells assistive technology which. */
function setMetricsOpen(open) {
    const isOpen = Boolean(open);
    const metricsGen = ++metricsOpenGeneration;
    const isStillOwned = () => metricsOpenGeneration === metricsGen;
    const panel = AppUI.getElement("metrics-panel");
    if (!isStillOwned()) return;
    const classMethod = isOpen ? "add" : "remove";
    try {
        const classList = panel?.classList;
        if (!isStillOwned()) return;
        const mutateClass = classList?.[classMethod];
        if (!isStillOwned()) return;
        if (typeof mutateClass === "function") {
            mutateClass.call(classList, "open");
        }
    } catch {
        // Partial or hostile DOM nodes may throw on classList access or mutation.
    }
    if (!isStillOwned()) return;
    const icon = AppUI.getElement("metrics-icon");
    if (!isStillOwned()) return;
    try {
        const setAttribute = icon?.setAttribute;
        if (!isStillOwned()) return;
        if (typeof setAttribute === "function") {
            setAttribute.call(icon, "aria-expanded", String(isOpen));
        }
    } catch {
        // Partial or hostile DOM nodes may throw on setAttribute.
    }
}

/**
 * The 📊 icon is a disclosure button: click, Enter or Space toggles the panel
 * (hover still previews it), Escape closes it, and so does moving focus away.
 */
function initMetricsDisclosure() {
    const icon = AppUI.getElement("metrics-icon");
    const panel = AppUI.getElement("metrics-panel");
    /** @type {HTMLElement | null} */
    let container = null;
    try {
        container = icon?.parentElement ?? null;
    } catch {
        return;
    }
    if (!icon || !panel || !container) return;
    /** @param {number} genAtStart */
    const isPanelOpen = (genAtStart) => {
        try {
            const classList = panel.classList;
            if (metricsOpenGeneration !== genAtStart) return false;
            const contains = classList?.contains;
            if (metricsOpenGeneration !== genAtStart) return false;
            return Boolean(typeof contains === "function" && contains.call(classList, "open"));
        } catch {
            return false;
        }
    };
    const toggle = () => {
        const genAtStart = metricsOpenGeneration;
        const open = isPanelOpen(genAtStart);
        if (metricsOpenGeneration !== genAtStart) return;
        setMetricsOpen(!open);
    };
    addElementListener(icon, "click", toggle);
    addElementListener(icon, "keydown", (event) => {
        const genAtStart = metricsOpenGeneration;
        try {
            if (event) {
                const key = event.key;
                if (metricsOpenGeneration !== genAtStart) return;
                if (key === "Enter" || key === " ") {
                    const preventDefault = event.preventDefault;
                    if (metricsOpenGeneration !== genAtStart) return;
                    if (typeof preventDefault === "function") preventDefault.call(event); // Space would scroll the page.
                    if (metricsOpenGeneration !== genAtStart) return;
                    toggle();
                }
            }
        } catch {
            // Ignore hostile or partial keydown events.
        }
    });
    addElementListener(container, "keydown", (event) => {
        const genAtStart = metricsOpenGeneration;
        try {
            if (event && event.key === "Escape") {
                if (metricsOpenGeneration !== genAtStart) return;
                if (!isPanelOpen(genAtStart) || metricsOpenGeneration !== genAtStart) return;
                const preventDefault = event.preventDefault;
                if (metricsOpenGeneration !== genAtStart) return;
                if (typeof preventDefault === "function") preventDefault.call(event);
                if (metricsOpenGeneration !== genAtStart) return;
                setMetricsOpen(false);
                const expectedGen = genAtStart + 1;
                if (metricsOpenGeneration !== expectedGen) return;
                try {
                    const focus = icon.focus;
                    if (metricsOpenGeneration !== expectedGen) return;
                    if (typeof focus === "function") focus.call(icon);
                } catch {
                    // Focus restoration is best-effort on partial/hostile DOMs.
                }
            }
        } catch {
            // Ignore hostile or partial keydown events.
        }
    });
    // The panel is focusable (tabindex -1), so selecting the session ID in it
    // keeps focus inside and the panel open.
    addElementListener(container, "focusout", (event) => {
        const genAtStart = metricsOpenGeneration;
        /** @type {Node | null} */
        let target = null;
        try {
            target = /** @type {Node | null} */ (event ? event.relatedTarget : null);
        } catch {
            // Keep target null when reading relatedTarget throws.
        }
        if (metricsOpenGeneration !== genAtStart) return;
        let stillInside = false;
        try {
            const contains = container.contains;
            if (metricsOpenGeneration !== genAtStart) return;
            if (typeof contains === "function") {
                stillInside = Boolean(contains.call(container, target));
            }
        } catch {
            // Treat throwing contains() as focus leaving the panel.
        }
        if (metricsOpenGeneration !== genAtStart) return;
        if (!stillInside) setMetricsOpen(false);
    });
}

const COMMON_ONLY_MODELS = new Set([
    "live_avatar_rev23_rc4",
    "live_avatar_v2_rev25_rc2",
    "gemini_api_beyond_live_rev23_rc3",
    "gemini_live_rev25",
]);

const US_CENTRAL1_REGIONAL_ONLY_MODELS = new Set([
    "gemini-3.5-live-early-exp",
]);

function isCommonEnvironment(envVal) {
    return (
        envVal === "autopush-common" ||
        envVal === "staging-common" ||
        envVal === "autopush-vertex-bidi" ||
        envVal === "autopush-vertex-us-bidi"
    );
}

/**
 * Normalizes a transport mode value to "websocket" or "webrtc", matching
 * GeminiLiveAPI.setTransportMode().
 * @param {unknown} mode
 * @returns {"webrtc" | "websocket"}
 */
function normalizeTransportMode(mode) {
    return typeof mode === "string" && mode.trim().toLowerCase() === "websocket"
        ? "websocket"
        : "webrtc";
}

// Prod Vertex does not support WebRTC yet, so it always uses WebSocket.
function isWebSocketOnlyEnvironment(envVal) {
    return typeof envVal === "string" && envVal.trim().toLowerCase() === "prod";
}

let transportSyncGeneration = 0;
let transportChangeGeneration = 0;

function syncTransportForEnvironment(envVal) {
    const syncGen = ++transportSyncGeneration;
    const changeAtStart = transportChangeGeneration;
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        transportSyncGeneration === syncGen &&
        transportChangeGeneration === changeAtStart &&
        restoreSettingsGeneration === restoreAtStart;
    const transportSelect = AppUI.getControl("transportMode");
    if (!transportSelect || !isStillOwned()) return;
    try {
        if (isWebSocketOnlyEnvironment(envVal)) {
            const currentTransport = transportSelect.value;
            if (!isStillOwned()) return;
            const preferredTransport = readAppStateWithFallback("preferredTransport", null);
            if (!isStillOwned()) return;
            if (!preferredTransport && typeof currentTransport === "string") {
                writeAppStateWithFallback(
                    "preferredTransport",
                    currentTransport,
                    "set preferredTransport",
                    isStillOwned
                );
                if (!isStillOwned()) return;
            }
            if (normalizeTransportMode(currentTransport) === "webrtc") {
                transportSelect.value = "websocket";
            }
        } else {
            const preferredTransport = readAppStateWithFallback("preferredTransport", null);
            if (!isStillOwned()) return;
            if (typeof preferredTransport === "string" && preferredTransport) {
                // Back from a WebSocket-only environment: restore the user's choice.
                transportSelect.value = preferredTransport;
            }
        }
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to sync transport mode:", error);
    }
}

// On prod mREP, gemini-3.8-live is served by the GRoot "bidi" pool, which
// supports WebRTC; gemini-3.1 models go to "genai-rapid", which does not.
const PROD_US_REP_MODEL = "gemini-3.8-live";

let environmentChangeGeneration = 0;
let modelChangeGeneration = 0;
let modelEnvRewriteGeneration = 0;

function handleEnvironmentChange() {
    const envGen = ++environmentChangeGeneration;
    const modelRewriteAtStart = modelEnvRewriteGeneration;
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        environmentChangeGeneration === envGen &&
        modelEnvRewriteGeneration === modelRewriteAtStart &&
        restoreSettingsGeneration === restoreAtStart;
    const envVal = AppUI.getValue("envApiHost");
    if (!isStillOwned()) return;
    const modelSelect = AppUI.getControl("liveApiModel");
    if (!isStillOwned()) return;
    if (modelSelect) {
        try {
            const isCommon = isCommonEnvironment(envVal);
            const rawModel = modelSelect.value;
            if (!isStillOwned()) return;
            const currentModel = typeof rawModel === "string" ? rawModel : "";
            if (envVal === "prod-us-rep") {
                modelSelect.value = PROD_US_REP_MODEL;
            } else if (!isCommon && COMMON_ONLY_MODELS.has(currentModel)) {
                modelSelect.value = "gemini-3.1-flash-live-preview-04-2026";
            } else if (isCommon && !COMMON_ONLY_MODELS.has(currentModel)) {
                modelSelect.value = "live_avatar_v2_rev25_rc2";
            } else if (
                US_CENTRAL1_REGIONAL_ONLY_MODELS.has(currentModel) &&
                (envVal === "autopush-us-rep" || envVal === "staging-us-rep")
            ) {
                modelSelect.value = "gemini-3.1-flash-live-preview-04-2026";
            }
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to update model for environment:", error);
        }
        if (!isStillOwned()) return;
    }
    syncTransportForEnvironment(envVal);
    if (!isStillOwned()) return;
    saveSettings(); // Programmatic changes don't fire change events.
}

function handleModelChange() {
    const modelGen = ++modelChangeGeneration;
    const envGenAtStart = environmentChangeGeneration;
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        modelChangeGeneration === modelGen &&
        environmentChangeGeneration === envGenAtStart &&
        restoreSettingsGeneration === restoreAtStart;
    const selectedModel = AppUI.getValue("liveApiModel");
    if (!isStillOwned() || !US_CENTRAL1_REGIONAL_ONLY_MODELS.has(selectedModel)) {
        return;
    }
    modelEnvRewriteGeneration++;

    const locationInput = AppUI.getControl("location");
    if (!isStillOwned()) return;
    if (locationInput) {
        try {
            const currentLocation = locationInput.value;
            if (!isStillOwned()) return;
            if (currentLocation !== "us-central1") {
                locationInput.value = "us-central1";
            }
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to update location for model:", error);
        }
        if (!isStillOwned()) return;
    }

    const envSelect = AppUI.getControl("envApiHost");
    if (!isStillOwned()) return;
    if (envSelect) {
        let nextEnv = "";
        try {
            const rawEnv = envSelect.value;
            if (!isStillOwned()) return;
            const envVal = typeof rawEnv === "string" ? rawEnv : "";
            nextEnv = envVal;
            let targetEnv = "";
            if (envVal === "staging-us-rep" || envVal === "staging-common") {
                targetEnv = "staging";
            } else if (envVal === "autopush-us-rep" || isCommonEnvironment(envVal)) {
                targetEnv = "autopush";
            } else if (envVal === "prod-us-rep") {
                targetEnv = "prod";
            }
            if (targetEnv) {
                envSelect.value = targetEnv;
                nextEnv = targetEnv;
            }
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to update environment for model:", error);
        }
        if (!isStillOwned()) return;
        syncTransportForEnvironment(nextEnv);
        if (!isStillOwned()) return;
    }
    saveSettings(); // Programmatic changes don't fire change events.
}

// --- Input Handlers ---
// --- Branded voice samples ---
// Samples are sent as 24 kHz mono 16-bit WAV, the format used by
// feature/Live_API_Branded_Voice.ipynb, whatever format the user provides.
const VOICE_SAMPLE_RATE = 24000;
const MIN_VOICE_SAMPLE_S = 10;
// The voice sample and avatar image travel base64-encoded in the setup message,
// which the backend caps at 64 MB (MAX_CLIENT_MESSAGE_BYTES in main.py). These
// limits keep both together well under it: 5 min of 24 kHz 16-bit WAV is
// 19 MB as base64, a 20 MB image 27 MB.
const MAX_VOICE_SAMPLE_S = 300;
// Checked before a voice file is read, so a huge file is refused without
// decoding it all into memory first. 5 min of uncompressed 96 kHz 24-bit
// stereo WAV is 173 MB.
const MAX_VOICE_FILE_BYTES = 200 * 1024 * 1024;
const MAX_AVATAR_IMAGE_BYTES = 20 * 1024 * 1024;
// Function declarations are posted to /api/post_endpoint, where aiohttp's
// default client_max_size is 1 MiB. Capping the file at 512 KB leaves headroom
// for the JSON envelope and rejects oversized files at pick time rather than
// failing every Connect with HTTP 413.
const MAX_FC_FILE_BYTES = 512 * 1024;
const AVATAR_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const BrandedVoices = new Map(); // voice-dropdown value -> base64 WAV

/** Extracts a non-empty human-readable reason from a caught error or rejection value. */
function errorReason(error) {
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
 * Safely reads `error.name` as a string, returning `""` on null, primitives, or throwing getters.
 * @param {unknown} error
 * @returns {string}
 */
function errorName(error) {
    if (!error || typeof error !== "object") return "";
    try {
        const name = /** @type {{ name?: unknown }} */ (error).name;
        return typeof name === "string" ? name : "";
    } catch {
        return "";
    }
}

/**
 * Reads a Blob as a base64 string (without its data-URL prefix).
 * When `isStillOwned` returns false, resolves to `""` without constructing or
 * reading from `FileReader`.
 * @param {Blob} blob
 * @param {() => boolean} [isStillOwned]
 * @returns {Promise<string>}
 */
function blobToBase64(blob, isStillOwned) {
    const isOwned = typeof isStillOwned === "function" ? isStillOwned : () => true;
    return new Promise((resolve, reject) => {
        let settled = false;
        /** @param {string} value */
        const finishResolve = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        /** @param {unknown} error */
        const finishReject = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        let ownershipThrew = false;
        const checkOwned = () => {
            ownershipThrew = true;
            const owned = Boolean(isOwned());
            ownershipThrew = false;
            return owned;
        };
        try {
            if (!checkOwned()) {
                finishResolve("");
                return;
            }
            const reader = new FileReader();
            if (!checkOwned()) {
                finishResolve("");
                return;
            }
            reader.onload = () => {
                if (settled) return;
                let owned;
                try {
                    owned = Boolean(isOwned());
                } catch (error) {
                    finishReject(error || new Error("could not read the file."));
                    return;
                }
                if (!owned) {
                    finishResolve("");
                    return;
                }
                let rawResult;
                try {
                    rawResult = reader.result;
                } catch (error) {
                    if (settled) return;
                    try {
                        if (!isOwned()) {
                            finishResolve("");
                            return;
                        }
                    } catch {
                        // Preserve the reader.result error if isOwned() also throws.
                    }
                    finishReject(error || new Error("could not read the file."));
                    return;
                }
                if (settled) return;
                try {
                    if (!isOwned()) {
                        finishResolve("");
                        return;
                    }
                } catch (error) {
                    finishReject(error || new Error("could not read the file."));
                    return;
                }
                const result = typeof rawResult === "string" ? rawResult : "";
                const comma = result.indexOf(",");
                finishResolve(comma === -1 ? "" : result.slice(comma + 1));
            };
            if (settled) return;
            if (!checkOwned()) {
                finishResolve("");
                return;
            }
            /** @param {string} fallbackMessage */
            const handleFailure = (fallbackMessage) => {
                if (settled) return;
                let owned;
                try {
                    owned = Boolean(isOwned());
                } catch (error) {
                    finishReject(error || new Error(fallbackMessage));
                    return;
                }
                if (!owned) {
                    finishResolve("");
                    return;
                }
                let error;
                try {
                    error = reader.error;
                } catch (readError) {
                    error = readError;
                }
                if (settled) return;
                try {
                    if (!isOwned()) {
                        finishResolve("");
                        return;
                    }
                } catch (ownershipError) {
                    finishReject(error || ownershipError || new Error(fallbackMessage));
                    return;
                }
                finishReject(error || new Error(fallbackMessage));
            };
            reader.onerror = () => handleFailure("could not read the file.");
            if (settled) return;
            if (!checkOwned()) {
                finishResolve("");
                return;
            }
            reader.onabort = () => handleFailure("the file read was aborted.");
            if (settled) return;
            if (!checkOwned()) {
                finishResolve("");
                return;
            }
            const readAsDataURL = reader.readAsDataURL;
            if (settled) return;
            if (!checkOwned()) {
                finishResolve("");
                return;
            }
            if (typeof readAsDataURL !== "function") {
                finishReject(new TypeError("reader.readAsDataURL is not a function"));
                return;
            }
            readAsDataURL.call(reader, blob);
            if (!settled && !checkOwned()) {
                finishResolve("");
            }
        } catch (error) {
            if (settled) return;
            if (!ownershipThrew) {
                try {
                    if (!isOwned()) {
                        finishResolve("");
                        return;
                    }
                } catch {
                    // Preserve the original FileReader error if isOwned() also throws.
                }
            }
            finishReject(error);
        }
    });
}

/**
 * Resolves the browser's OfflineAudioContext constructor across global and
 * WebKit-prefixed realms.
 * @returns {typeof OfflineAudioContext | null}
 */
function getOfflineAudioContextConstructor() {
    try {
        const ctor = globalThis.OfflineAudioContext;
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
                const ctor = win.OfflineAudioContext;
                if (typeof ctor === "function") return ctor;
            } catch {
                // Fall through to WebKit-prefixed lookup.
            }
        }
        try {
            const webkitCtor = win.webkitOfflineAudioContext;
            if (typeof webkitCtor === "function") return webkitCtor;
        } catch {
            // Fall through to null.
        }
    }
    return null;
}

/**
 * Converts any audio the browser can decode to a 24 kHz mono WAV sample.
 * Audio longer than MAX_VOICE_SAMPLE_S is refused, or with `clip` cut to it.
 * @param {ArrayBuffer} audioData
 * @param {{clip?: boolean} | null} [options]
 * @param {() => boolean} [isStillOwned]
 * @returns {Promise<{base64: string, durationS: number}>}
 */
async function toVoiceSample(audioData, options, isStillOwned) {
    const isOwned = typeof isStillOwned === "function" ? isStillOwned : () => true;
    let ownershipThrew = false;
    let catchOwnershipThrew = false;
    let superseded = false;
    const checkOwned = () => {
        if (superseded) return false;
        ownershipThrew = true;
        const owned = Boolean(isOwned());
        ownershipThrew = false;
        if (!owned) {
            superseded = true;
        }
        return owned;
    };
    const observeCatchSuperseded = () => {
        if (superseded || ownershipThrew || catchOwnershipThrew) return;
        try {
            if (!isOwned()) {
                superseded = true;
            }
        } catch {
            catchOwnershipThrew = true;
            // Preserve the original error if isOwned() also throws.
        }
    };
    try {
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const clip = Boolean(isNonArrayObject(options) && readProp(options, "clip"));
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const OfflineAudioContextCtor = getOfflineAudioContextConstructor();
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (!OfflineAudioContextCtor) {
            throw new Error("OfflineAudioContext is not supported in this browser.");
        }
        // Offline contexts can decode too, and need no closing; Chrome limits how
        // many realtime AudioContexts a page may hold.
        const decodeContext = new OfflineAudioContextCtor(1, 1, VOICE_SAMPLE_RATE);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const decodeAudioData = decodeContext.decodeAudioData;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (typeof decodeAudioData !== "function") {
            throw new TypeError("decodeContext.decodeAudioData is not a function");
        }
        let decodePromise;
        let decoded;
        try {
            decodePromise = decodeAudioData.call(decodeContext, audioData);
            if (!checkOwned()) {
                suppressScriptNativePromiseRejection(decodePromise);
                return { base64: "", durationS: 0 };
            }
            const decodeResult = await awaitOwnedValue(decodePromise, checkOwned, { fallbackNativePromise: true });
            if (decodeResult.superseded) {
                return { base64: "", durationS: 0 };
            }
            decoded = /** @type {AudioBuffer} */ (decodeResult.value);
        } catch (error) {
            if (decodePromise !== undefined) {
                observeCatchSuperseded();
            }
            suppressScriptNativePromiseRejection(decodePromise, observeCatchSuperseded);
            if (superseded) {
                return { base64: "", durationS: 0 };
            }
            throw error;
        }
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (!decoded || typeof decoded !== "object") {
            throw new Error("it contains no audio.");
        }
        const decodedDuration = decoded.duration;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (!Number.isFinite(decodedDuration) || decodedDuration <= 0) {
            throw new Error("it contains no audio.");
        }
        if (decodedDuration > MAX_VOICE_SAMPLE_S && !clip) {
            throw new Error(
                `it is ${formatMinutes(decodedDuration)} long; samples are limited to ` +
                `${formatMinutes(MAX_VOICE_SAMPLE_S)}.`
            );
        }
        const durationS = Math.min(decodedDuration, MAX_VOICE_SAMPLE_S);
        const frameCount = Math.ceil(durationS * VOICE_SAMPLE_RATE);
        if (!Number.isSafeInteger(frameCount) || frameCount <= 0) {
            throw new Error("it contains no audio.");
        }
        const offline = new OfflineAudioContextCtor(
            1, // Mixing to a mono destination downmixes stereo input.
            frameCount, // Rendering stops here, cutting longer audio.
            VOICE_SAMPLE_RATE
        );
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const createBufferSource = offline.createBufferSource;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (typeof createBufferSource !== "function") {
            throw new TypeError("offline.createBufferSource is not a function");
        }
        const source = createBufferSource.call(offline);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        source.buffer = decoded;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const connectSource = /** @type {(destinationNode: AudioNode) => AudioNode} */ (source.connect);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (typeof connectSource !== "function") {
            throw new TypeError("source.connect is not a function");
        }
        const destination = offline.destination;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        connectSource.call(source, destination);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const startSource = source.start;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (typeof startSource !== "function") {
            throw new TypeError("source.start is not a function");
        }
        startSource.call(source);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const startRendering = offline.startRendering;
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (typeof startRendering !== "function") {
            throw new TypeError("offline.startRendering is not a function");
        }
        let renderPromise;
        let rendered;
        try {
            renderPromise = startRendering.call(offline);
            if (!checkOwned()) {
                suppressScriptNativePromiseRejection(renderPromise);
                return { base64: "", durationS: 0 };
            }
            const renderResult = await awaitOwnedValue(renderPromise, checkOwned, { fallbackNativePromise: true });
            if (renderResult.superseded) {
                return { base64: "", durationS: 0 };
            }
            rendered = /** @type {AudioBuffer} */ (renderResult.value);
        } catch (error) {
            if (renderPromise !== undefined) {
                observeCatchSuperseded();
            }
            suppressScriptNativePromiseRejection(renderPromise, observeCatchSuperseded);
            if (superseded) {
                return { base64: "", durationS: 0 };
            }
            throw error;
        }
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (!rendered || typeof rendered !== "object") {
            throw new Error("it contains no audio.");
        }
        const wavBlob = bufferToWave(rendered);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        const base64 = await blobToBase64(wavBlob, checkOwned);
        if (!checkOwned()) return { base64: "", durationS: 0 };
        if (!base64) {
            throw new Error("it contains no audio.");
        }
        return { base64, durationS };
    } catch (error) {
        if (superseded) {
            return { base64: "", durationS: 0 };
        }
        if (!ownershipThrew && !catchOwnershipThrew) {
            try {
                if (!isOwned()) {
                    return { base64: "", durationS: 0 };
                }
            } catch {
                // Preserve the original error if isOwned() also throws.
            }
        }
        throw error;
    }
}

/**
 * Rounds up, so a duration over a limit never reads as equal to it.
 * @param {number} seconds
 */
function formatMinutes(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "0 min";
    return `${Math.ceil(seconds / 6) / 10} min`;
}

/**
 * Rounds up, as above.
 * @param {number} bytes
 */
function formatMegabytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "0 MB";
    return `${Math.ceil(bytes / 104857.6) / 10} MB`;
}

/**
 * Rounds up, as above.
 * @param {number} bytes
 */
function formatKilobytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "0 KB";
    return `${Math.ceil(bytes / 1024)} KB`;
}

/**
 * Validates an optional Blob/File byte size against `maxBytes`.
 * @param {unknown} size
 * @param {{ maxBytes: number, kind: string, formatLimit: (bytes: number) => string, allowEmpty?: boolean }} options
 */
function validateUploadSize(size, { maxBytes, kind, formatLimit, allowEmpty = false }) {
    if (size === undefined) return;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
        throw new Error(`the ${kind} size is invalid.`);
    }
    if (!allowEmpty && size === 0) {
        throw new Error(`the ${kind} is empty.`);
    }
    if (size > maxBytes) {
        throw new Error(`it is ${formatLimit(size)}; ${kind}s are limited to ${formatLimit(maxBytes)}.`);
    }
}

let addBrandedVoiceGeneration = 0;
let lastSelectedBrandedVoiceGen = 0;
/** @type {Set<string>} */
const pendingBrandedVoiceIds = new Set();

/**
 * Adds a voice to the Branded Voice dropdown and selects it.
 * @param {unknown} name
 * @param {unknown} base64
 * @returns {boolean} True when the voice was added to the dropdown and registered.
 */
function addBrandedVoice(name, base64) {
    const addGen = ++addBrandedVoiceGeneration;
    const selectionGenAtStart = brandedVoiceSelectionGeneration;
    const voiceRecordAtStart = snapshotAttempt("voiceAttempt");
    const hasScalarOwnership = () =>
        addBrandedVoiceGeneration === addGen &&
        brandedVoiceSelectionGeneration === selectionGenAtStart;
    const isOwnedBeforeBump = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("voiceAttempt", voiceRecordAtStart) &&
        hasScalarOwnership();
    if (!isOwnedBeforeBump()) return false;
    const dropdown = AppUI.getControl("voice-dropdown");
    if (!dropdown || !isOwnedBeforeBump()) {
        return false;
    }
    /** @type {Document} */
    let doc;
    /** @type {(tagName: string) => HTMLElement | null} */
    let createElement;
    /** @type {(node: Node) => Node} */
    let appendChild;
    try {
        const docCandidate = globalThis.document;
        if (!docCandidate || !isOwnedBeforeBump()) return false;
        const appendFn = dropdown.appendChild;
        if (typeof appendFn !== "function" || !isOwnedBeforeBump()) return false;
        const createFn = docCandidate.createElement;
        if (typeof createFn !== "function" || !isOwnedBeforeBump()) return false;
        doc = docCandidate;
        createElement = createFn;
        appendChild = appendFn;
    } catch (error) {
        if (!isOwnedBeforeBump()) return false;
        errorScriptQuietly("Could not add branded voice option:", error);
        return false;
    }
    let label;
    try {
        label = typeof name === "string" ? name : String(name ?? "");
    } catch {
        label = "";
    }
    if (!isOwnedBeforeBump()) return false;
    let id = "";
    try {
        try {
            const option = /** @type {HTMLOptionElement | null} */ (createElement.call(doc, "option"));
            if (!option || typeof option !== "object" || !isOwnedBeforeBump()) return false;
            let nextNum = BrandedVoices.size + 1;
            while (BrandedVoices.has(`custom-${nextNum}`) || pendingBrandedVoiceIds.has(`custom-${nextNum}`)) {
                nextNum += 1;
            }
            id = `custom-${nextNum}`;
            pendingBrandedVoiceIds.add(id);
            option.value = id;
            if (!isOwnedBeforeBump()) return false;
            option.textContent = label;
            if (!isOwnedBeforeBump()) return false;
            appendChild.call(dropdown, option);
        } catch (error) {
            if (!isOwnedBeforeBump()) return false;
            errorScriptQuietly("Could not add branded voice option:", error);
            return false;
        }
        const voiceData = typeof base64 === "string" ? base64 : "";
        if (!isOwnedBeforeBump()) {
            // The option is already appended under a unique ID; register its
            // payload without clobbering the newer voice selection or attempt.
            if (!BrandedVoices.has(id)) {
                BrandedVoices.set(id, voiceData);
            }
            return true;
        }
        const bumped = bumpAttempt("voiceAttempt", "bump voiceAttempt", hasScalarOwnership); // Supersedes voice files still being read.
        const isStillOwnedAfterBump = () =>
            hasScalarOwnership() &&
            !isAttemptRecordSuperseded("voiceAttempt", bumped) &&
            hasScalarOwnership();
        BrandedVoices.set(id, voiceData);
        if (!isStillOwnedAfterBump()) return true;
        let selectedId = id;
        try {
            dropdown.value = id;
        } catch {
            if (!isStillOwnedAfterBump()) return true;
            // Keep the registered voice and sync selection from the dropdown's current value.
            const currentValue = readProp(dropdown, "value");
            selectedId = typeof currentValue === "string" ? currentValue : "";
        }
        if (!isStillOwnedAfterBump()) return true;
        selectBrandedVoice(selectedId);
        const hasPostSelectScalarOwnership = () =>
            addBrandedVoiceGeneration === addGen &&
            brandedVoiceSelectionGeneration === selectionGenAtStart + 1;
        if (
            hasPostSelectScalarOwnership() &&
            !isAttemptRecordSuperseded("voiceAttempt", bumped) &&
            hasPostSelectScalarOwnership()
        ) {
            lastSelectedBrandedVoiceGen = addGen;
        }
        return true;
    } finally {
        if (id) {
            pendingBrandedVoiceIds.delete(id);
        }
    }
}

let brandedVoiceSelectionGeneration = 0;

/** @param {string} [selectedValue] */
function selectBrandedVoice(selectedValue) {
    const selectionGen = ++brandedVoiceSelectionGeneration;
    const voiceRecord = snapshotAttempt("voiceAttempt");
    const isStillOwned = () =>
        brandedVoiceSelectionGeneration === selectionGen &&
        !isAttemptRecordSuperseded("voiceAttempt", voiceRecord) &&
        brandedVoiceSelectionGeneration === selectionGen;
    if (!isStillOwned()) return;
    const selected = typeof selectedValue === "string" ? selectedValue : AppUI.getValue("voice-dropdown");
    if (!isStillOwned()) return;
    const voice = selected ? BrandedVoices.get(selected) : "";
    if (!isStillOwned()) return;
    writeAppStateWithFallback(
        "customVoiceBase64",
        typeof voice === "string" ? voice : "",
        "set customVoiceBase64",
        isStillOwned
    );
}

// --- Custom avatar image ---
/** Sets the avatar image, unless a later avatar choice than `attempt` was made meanwhile. */
async function setAvatarImage(blob, name, attempt, attemptCount = AppStateAttemptCounts.avatarAttempt) {
    const isAvatarNotStale = () => !isAttemptStale("avatarAttempt", attempt, attemptCount);
    let superseded = false;
    let ownershipThrew = false;
    const checkOwned = () => {
        if (superseded) return false;
        ownershipThrew = true;
        const owned = isAvatarNotStale();
        ownershipThrew = false;
        if (!owned) {
            superseded = true;
        }
        return owned;
    };
    const isAvatarOwned = () => {
        if (superseded) return false;
        if (isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) {
            superseded = true;
            return false;
        }
        return true;
    };
    try {
        if (!checkOwned()) return;
        if (!blob || typeof blob !== "object") {
            throw new Error("use a PNG, JPEG or WebP image.");
        }
        const rawType = blob.type;
        if (!checkOwned()) return;
        const mimeType = typeof rawType === "string" ? rawType.split(";", 1)[0].trim().toLowerCase() : "";
        if (!AVATAR_IMAGE_TYPES.has(mimeType)) {
            throw new Error("use a PNG, JPEG or WebP image.");
        }
        const blobSize = blob.size;
        if (!checkOwned()) return;
        validateUploadSize(blobSize, {
            maxBytes: MAX_AVATAR_IMAGE_BYTES,
            kind: "image",
            formatLimit: formatMegabytes,
        });
        const base64 = await blobToBase64(blob, checkOwned);
        if (!checkOwned()) return;
        if (!base64) {
            throw new Error("the image is empty.");
        }
        setAppState("customAvatar", { image: base64, mimeType });
        if (!isAvatarOwned()) return;
        const avatarLabel = typeof name === "string" && name.trim() ? name : "custom";
        setOwnedText(AppUI, "avatarName", `Avatar: ${avatarLabel}`, isAvatarOwned);
        if (!isAvatarOwned()) return;
        setOwnedHidden(AppUI, "avatarStockLink", false, isAvatarOwned);
    } catch (error) {
        if (superseded) return;
        if (!ownershipThrew) {
            try {
                if (!isAvatarNotStale()) {
                    superseded = true;
                    return;
                }
            } catch {
                // Preserve the original error if isAvatarNotStale() also throws.
            }
        }
        throw error;
    }
}

/**
 * Extracts the first selected file from a file-input change event and clears
 * the input value so picking the same file again still fires change.
 * @param {Event | null | undefined} event
 * @returns {File | null}
 */
function takeSelectedFile(event) {
    if (!event || typeof event !== "object") return null;
    try {
        const target = /** @type {HTMLInputElement | null | undefined} */ (event.target);
        if (!target || typeof target !== "object") return null;
        const files = target.files;
        const file = files && typeof files === "object" ? files[0] : null;
        if (!file || typeof file !== "object") return null;
        try {
            target.value = ""; // So choosing the same file again fires change.
        } catch {
            // Synthetic or read-only targets may reject value resets.
        }
        return file;
    } catch {
        return null;
    }
}

/**
 * Reads a File's name safely, falling back when a getter throws or is non-string/blank.
 * @param {{ name?: unknown } | null | undefined} file
 * @returns {string}
 */
function safeFileName(file) {
    if (!file || typeof file !== "object") return "file";
    try {
        const name = file.name;
        return typeof name === "string" && name.trim() ? name : "file";
    } catch {
        return "file";
    }
}

async function handleAvatarFileInputChange(event) {
    const file = takeSelectedFile(event);
    if (!file) return;
    const fileName = safeFileName(file);
    const expectedCount = AppStateAttemptCounts.avatarAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isCatchSuperseded = () =>
        hasAttempt
            ? isAttemptSuperseded("avatarAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.avatarAttempt !== expectedCount;
    try {
        ({ attempt, count: attemptCount } = nextAttempt("avatarAttempt"));
        hasAttempt = true;
        if (isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) return;
        await setAvatarImage(file, fileName, attempt, attemptCount);
    } catch (error) {
        if (isCatchSuperseded()) return;
        const modalOpenBeforeError = modalOpenAttemptCount;
        const dialogGenBeforeError = showModalGeneration;
        const reason = errorReason(error);
        if (
            isCatchSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeError ||
            showModalGeneration !== dialogGenBeforeError
        ) {
            return;
        }
        AppUI.showModal(`Could not use "${fileName}" as the avatar: ${reason}`);
    }
}

async function useSampleAvatar() {
    const expectedCount = AppStateAttemptCounts.avatarAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isCatchSuperseded = () =>
        hasAttempt
            ? isAttemptSuperseded("avatarAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.avatarAttempt !== expectedCount;
    let fetchPromise;
    let blobPromise;
    try {
        ({ attempt, count: attemptCount } = nextAttempt("avatarAttempt"));
        hasAttempt = true;
        if (isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) return;
        const isAvatarOwned = () => !isAttemptSuperseded("avatarAttempt", attempt, attemptCount);
        const isAvatarNotStale = () => !isAttemptStale("avatarAttempt", attempt, attemptCount);
        fetchPromise = fetch("/frontend/assets/avatar_image.png");
        if (!isAvatarOwned()) {
            suppressScriptNativePromiseRejection(fetchPromise);
            return;
        }
        const fetchResult = await awaitOwnedValue(fetchPromise, isAvatarOwned, { fallbackNativePromise: true });
        if (fetchResult.superseded || isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) return;
        const response = /** @type {Response} */ (fetchResult.value);
        const ok = response.ok;
        if (isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) return;
        if (!ok) {
            const status = /** @type {unknown} */ (response.status);
            if (isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) return;
            const statusLabel =
                typeof status === "number" && Number.isFinite(status)
                    ? String(status)
                    : typeof status === "string" && status.trim()
                      ? status.trim()
                      : "unknown";
            throw new Error(`HTTP ${statusLabel}`);
        }
        const readBlob = response.blob;
        if (isAttemptSuperseded("avatarAttempt", attempt, attemptCount)) return;
        if (typeof readBlob !== "function") {
            throw new TypeError("response.blob is not a function");
        }
        blobPromise = readBlob.call(response);
        if (!isAvatarNotStale()) {
            suppressScriptNativePromiseRejection(blobPromise);
            return;
        }
        const blobResult = await awaitOwnedValue(blobPromise, isAvatarNotStale, { fallbackNativePromise: true });
        if (blobResult.superseded || isAttemptStale("avatarAttempt", attempt, attemptCount)) return;
        const blob = /** @type {Blob} */ (blobResult.value);
        await setAvatarImage(blob, "sample image", attempt, attemptCount);
    } catch (error) {
        let superseded = isCatchSuperseded();
        const observeSuperseded = () => {
            if (!superseded && isCatchSuperseded()) {
                superseded = true;
            }
        };
        suppressScriptNativePromiseRejection(fetchPromise, observeSuperseded);
        observeSuperseded();
        suppressScriptNativePromiseRejection(blobPromise, observeSuperseded);
        if (superseded || isCatchSuperseded()) return;
        const modalOpenBeforeError = modalOpenAttemptCount;
        const dialogGenBeforeError = showModalGeneration;
        const reason = errorReason(error);
        if (
            isCatchSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeError ||
            showModalGeneration !== dialogGenBeforeError
        ) {
            return;
        }
        AppUI.showModal(`Could not load the sample avatar image: ${reason}`);
    }
}

function useStockAvatar() {
    const bumped = bumpAttempt("avatarAttempt", "bump avatarAttempt");
    const isSuperseded = () => isAttemptRecordSuperseded("avatarAttempt", bumped);
    const isOwned = () => !isSuperseded();
    if (isSuperseded()) return;
    writeAppStateWithFallback("customAvatar", { image: "", mimeType: "image/png" }, "clear customAvatar", isOwned);
    if (isSuperseded()) return;
    setOwnedText(AppUI, "avatarName", "Avatar: Piper (stock)", isOwned);
    if (isSuperseded()) return;
    setOwnedHidden(AppUI, "avatarStockLink", true, isOwned);
}

async function handleAudioFileInputChange(event) {
    const file = takeSelectedFile(event);
    if (!file) return;
    const fileName = safeFileName(file);
    const expectedCount = AppStateAttemptCounts.voiceAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isCatchSuperseded = () =>
        hasAttempt
            ? isAttemptSuperseded("voiceAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.voiceAttempt !== expectedCount;

    let bufferPromise;
    let voiceStale = false;
    try {
        ({ attempt, count: attemptCount } = nextAttempt("voiceAttempt"));
        hasAttempt = true;
        if (isAttemptSuperseded("voiceAttempt", attempt, attemptCount)) return;
        const fileSize = file.size;
        if (isAttemptStale("voiceAttempt", attempt, attemptCount)) return;
        validateUploadSize(fileSize, {
            maxBytes: MAX_VOICE_FILE_BYTES,
            kind: "file",
            formatLimit: formatMegabytes,
        });
        if (isAttemptStale("voiceAttempt", attempt, attemptCount)) return;
        const readArrayBuffer = file.arrayBuffer;
        if (isAttemptStale("voiceAttempt", attempt, attemptCount)) return;
        if (typeof readArrayBuffer !== "function") {
            throw new TypeError("file.arrayBuffer is not a function");
        }
        const isVoiceNotStale = () => {
            if (voiceStale) return false;
            if (isAttemptStale("voiceAttempt", attempt, attemptCount)) {
                voiceStale = true;
                return false;
            }
            return true;
        };
        bufferPromise = readArrayBuffer.call(file);
        if (!isVoiceNotStale()) {
            suppressScriptNativePromiseRejection(bufferPromise);
            return;
        }
        const bufferResult = await awaitOwnedValue(bufferPromise, isVoiceNotStale, { fallbackNativePromise: true });
        if (bufferResult.superseded || !isVoiceNotStale()) return;
        const buffer = /** @type {ArrayBuffer} */ (bufferResult.value);
        const { base64, durationS } = await toVoiceSample(buffer, undefined, isVoiceNotStale);
        if (!base64 || !isVoiceNotStale()) return;
        const selectionGenBeforeAdd = brandedVoiceSelectionGeneration;
        const modalOpenBeforeAdd = modalOpenAttemptCount;
        const dialogGenBeforeAdd = showModalGeneration;
        const expectedVoiceCount = attemptCount + 1;
        const expectedAddGen = addBrandedVoiceGeneration + 1;
        if (!addBrandedVoice(fileName, base64)) {
            const hasAddFailureScalars = () =>
                addBrandedVoiceGeneration === expectedAddGen &&
                brandedVoiceSelectionGeneration === selectionGenBeforeAdd &&
                modalOpenAttemptCount === modalOpenBeforeAdd &&
                showModalGeneration === dialogGenBeforeAdd;
            if (
                !hasAddFailureScalars() ||
                isAttemptStale("voiceAttempt", attempt, attemptCount) ||
                !hasAddFailureScalars()
            ) {
                return;
            }
            throw new Error("the voice menu is unavailable.");
        }
        const voiceBump = AppStateAttemptLastBumped.voiceAttempt;
        const postAttempt = voiceBump && voiceBump.count === expectedVoiceCount ? voiceBump.attempt : undefined;
        const hasVoiceUploadScalars = () =>
            addBrandedVoiceGeneration === expectedAddGen &&
            lastSelectedBrandedVoiceGen === expectedAddGen &&
            brandedVoiceSelectionGeneration === selectionGenBeforeAdd + 1 &&
            AppStateAttemptCounts.voiceAttempt === expectedVoiceCount;
        const isVoiceUploadSuperseded = () => {
            if (!hasVoiceUploadScalars()) return true;
            if (postAttempt !== undefined) {
                if (postAttempt !== nextAttemptValue(attempt, expectedVoiceCount)) return true;
                if (isAttemptSuperseded("voiceAttempt", postAttempt, expectedVoiceCount)) return true;
                if (!hasVoiceUploadScalars()) return true;
            }
            return false;
        };
        if (isVoiceUploadSuperseded()) return;
        setOwnedText(AppUI, "fileName", `File: ${fileName} (${durationS.toFixed(1)} s)`, () => !isVoiceUploadSuperseded());
        const hasVoiceModalScalars = () =>
            modalOpenAttemptCount === modalOpenBeforeAdd && showModalGeneration === dialogGenBeforeAdd;
        if (!hasVoiceModalScalars() || isVoiceUploadSuperseded() || !hasVoiceModalScalars()) {
            return;
        }
        AppUI.showModal(
            durationS < MIN_VOICE_SAMPLE_S
                ? `"${fileName}" is ${durationS.toFixed(1)} s long. It is selected, but a ` +
                  `sample of at least ${MIN_VOICE_SAMPLE_S} s gives a more faithful voice.`
                : `Branded voice "${fileName}" is selected. It applies from the next connection.`
        );
    } catch (error) {
        let superseded = voiceStale || isCatchSuperseded();
        const observeSuperseded = () => {
            if (!superseded && isCatchSuperseded()) {
                superseded = true;
            }
        };
        suppressScriptNativePromiseRejection(bufferPromise, observeSuperseded);
        if (superseded || isCatchSuperseded()) return;
        const selectionGenBeforeReason = brandedVoiceSelectionGeneration;
        const addGenBeforeReason = addBrandedVoiceGeneration;
        const modalOpenBeforeReason = modalOpenAttemptCount;
        const dialogGenBeforeReason = showModalGeneration;
        const hasCatchReasonScalars = () =>
            brandedVoiceSelectionGeneration === selectionGenBeforeReason &&
            addBrandedVoiceGeneration === addGenBeforeReason &&
            modalOpenAttemptCount === modalOpenBeforeReason &&
            showModalGeneration === dialogGenBeforeReason;
        errorScriptQuietly("Could not read voice sample:", error);
        if (!hasCatchReasonScalars() || isCatchSuperseded() || !hasCatchReasonScalars()) return;
        const reason = errorReason(error);
        if (!hasCatchReasonScalars() || isCatchSuperseded() || !hasCatchReasonScalars()) {
            return;
        }
        AppUI.showModal(`Could not use "${fileName}" as a voice sample: ${reason}`);
    }
}

async function handleFcFileInputChange(event) {
    const file = takeSelectedFile(event);
    if (!file) return;
    const fileName = safeFileName(file);
    const expectedCount = AppStateAttemptCounts.fcAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isCatchSuperseded = () =>
        hasAttempt
            ? isAttemptSuperseded("fcAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.fcAttempt !== expectedCount;

    try {
        ({ attempt, count: attemptCount } = nextAttempt("fcAttempt"));
        hasAttempt = true;
        if (isAttemptSuperseded("fcAttempt", attempt, attemptCount)) return;
        const fileSize = file.size;
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        validateUploadSize(fileSize, {
            maxBytes: MAX_FC_FILE_BYTES,
            kind: "file",
            formatLimit: formatKilobytes,
            allowEmpty: true,
        });
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        const readText = file.text;
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        if (typeof readText !== "function") {
            throw new TypeError("file.text is not a function");
        }
        // Rejects if the file was moved or changed since it was picked. The
        // browsers' messages ("The operation was aborted.") don't say that.
        const isFcNotStale = () => !isAttemptStale("fcAttempt", attempt, attemptCount);
        /** @type {string} */
        let text;
        let textPromise;
        try {
            textPromise = readText.call(file);
            if (!isFcNotStale()) {
                suppressScriptNativePromiseRejection(textPromise);
                return;
            }
            const textResult = await awaitOwnedValue(textPromise, isFcNotStale, { fallbackNativePromise: true });
            if (textResult.superseded || isAttemptStale("fcAttempt", attempt, attemptCount)) return;
            text = /** @type {string} */ (textResult.value);
        } catch (error) {
            let superseded = isAttemptSuperseded("fcAttempt", attempt, attemptCount);
            const observeSuperseded = () => {
                if (!superseded && isAttemptSuperseded("fcAttempt", attempt, attemptCount)) {
                    superseded = true;
                }
            };
            suppressScriptNativePromiseRejection(textPromise, observeSuperseded);
            if (superseded || isAttemptSuperseded("fcAttempt", attempt, attemptCount)) return;
            const modalOpenBeforeReadError = modalOpenAttemptCount;
            const dialogGenBeforeReadError = showModalGeneration;
            const reason = errorReason(error);
            if (isAttemptSuperseded("fcAttempt", attempt, attemptCount)) return;
            if (
                modalOpenAttemptCount !== modalOpenBeforeReadError ||
                showModalGeneration !== dialogGenBeforeReadError
            ) {
                return;
            }
            throw new Error(`the file can't be read (${reason})`, { cause: error });
        }
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        const parsed = JSON.parse(text);
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        const apiClass = GeminiLiveAPI;
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        const toFunctionDeclarations = apiClass ? apiClass.toFunctionDeclarations : null;
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        if (typeof toFunctionDeclarations !== "function") {
            throw new TypeError("GeminiLiveAPI.toFunctionDeclarations is not a function");
        }
        const rawDeclarations = toFunctionDeclarations.call(apiClass, parsed);
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        /** @type {Record<string, unknown>[]} */
        const declarations = [];
        /** @type {string[]} */
        const declarationNames = [];
        let hasUnnamed = false;
        if (isArrayValue(rawDeclarations)) {
            const declarationCount = arrayLength(rawDeclarations);
            if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
            for (let i = 0; i < declarationCount; i++) {
                if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
                let d;
                try {
                    d = /** @type {unknown[]} */ (rawDeclarations)[i];
                } catch {
                    if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
                    hasUnnamed = true;
                    break;
                }
                if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
                if (!isNonArrayObject(d)) {
                    hasUnnamed = true;
                    break;
                }
                const rawName = readProp(d, "name");
                if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
                const trimmedName = typeof rawName === "string" ? rawName.trim() : "";
                if (!trimmedName) {
                    hasUnnamed = true;
                    break;
                }
                declarations.push(d);
                declarationNames.push(trimmedName);
            }
        }
        if (isAttemptStale("fcAttempt", attempt, attemptCount)) return;
        if (declarations.length === 0 || hasUnnamed) {
            throw new Error("expected a list of function declarations, each with a non-empty name");
        }
        setAppState("functionCallDefinition", declarations);
        const isFcOwned = () => !isAttemptSuperseded("fcAttempt", attempt, attemptCount);
        if (!isFcOwned()) return;
        const modalOpenBeforeUi = modalOpenAttemptCount;
        const dialogGenBeforeUi = showModalGeneration;
        const names = declarationNames.join(", ");
        setOwnedText(AppUI, "fcFileName", `File: ${fileName} (${names})`, isFcOwned);
        if (!isFcOwned()) return;
        setOwnedHidden(AppUI, "fcRemove", false, isFcOwned);
        if (
            !isFcOwned() ||
            modalOpenAttemptCount !== modalOpenBeforeUi ||
            showModalGeneration !== dialogGenBeforeUi
        ) {
            return;
        }
        AppUI.showModal(
            `Loaded ${declarations.length} function declaration(s) from "${fileName}". ` +
            "They apply from the next connection."
        );
    } catch (error) {
        if (isCatchSuperseded()) return;
        const modalOpenBeforeError = modalOpenAttemptCount;
        const dialogGenBeforeError = showModalGeneration;
        const reason = errorReason(error);
        if (
            isCatchSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeError ||
            showModalGeneration !== dialogGenBeforeError
        ) {
            return;
        }
        AppUI.showModal(`Could not use "${fileName}": ${reason}`);
    }
}

function removeFunctionDeclarations() {
    const bumped = bumpAttempt("fcAttempt", "bump fcAttempt");
    const isSuperseded = () => isAttemptRecordSuperseded("fcAttempt", bumped);
    const isOwned = () => !isSuperseded();
    if (isSuperseded()) return;
    writeAppStateWithFallback("functionCallDefinition", null, "clear functionCallDefinition", isOwned);
    if (isSuperseded()) return;
    setOwnedText(AppUI, "fcFileName", "", isOwned);
    if (isSuperseded()) return;
    setOwnedHidden(AppUI, "fcRemove", true, isOwned);
}

/**
 * @param {() => boolean} [isStillOwned]
 * @returns {FormControl[]}
 */
function getResponseModalityRadios(isStillOwned) {
    if (isStillOwned && !isStillOwned()) return [];
    try {
        const doc = globalThis.document;
        if (isStillOwned && !isStillOwned()) return [];
        if (!doc) return [];
        const querySelectorAll = doc.querySelectorAll;
        if (isStillOwned && !isStillOwned()) return [];
        if (typeof querySelectorAll !== "function") return [];
        const nodes = /** @type {unknown} */ (
            querySelectorAll.call(doc, 'md-radio[name="responseModality"]')
        );
        if (isStillOwned && !isStillOwned()) return [];
        if (!nodes || typeof nodes !== "object") return [];
        /** @type {unknown[]} */
        const list = [];
        let iteratedCleanly = false;
        let iterator;
        try {
            iterator = /** @type {Iterable<unknown>} */ (nodes)[Symbol.iterator];
        } catch {
            iterator = null;
        }
        if (isStillOwned && !isStillOwned()) return [];
        if (typeof iterator === "function") {
            try {
                const iter = iterator.call(nodes);
                if (isStillOwned && !isStillOwned()) return [];
                if (iter && typeof iter === "object") {
                    const next = iter.next;
                    if (isStillOwned && !isStillOwned()) return [];
                    if (typeof next === "function") {
                        while (true) {
                            if (isStillOwned && !isStillOwned()) return [];
                            const step = next.call(iter);
                            if (isStillOwned && !isStillOwned()) return [];
                            if (!step || typeof step !== "object") break;
                            const done = step.done;
                            if (isStillOwned && !isStillOwned()) return [];
                            if (done) {
                                iteratedCleanly = true;
                                break;
                            }
                            const value = step.value;
                            if (isStillOwned && !isStillOwned()) return [];
                            list.push(value);
                        }
                    }
                }
            } catch {
                // Fall back to indexed reads below if iteration fails.
                if (isStillOwned && !isStillOwned()) return [];
            }
        }
        if (isStillOwned && !isStillOwned()) return [];
        if (!iteratedCleanly) {
            const count = arrayLength(nodes);
            if (isStillOwned && !isStillOwned()) return [];
            if (count > 0) {
                list.length = 0;
                for (let i = 0; i < count; i++) {
                    if (isStillOwned && !isStillOwned()) return [];
                    try {
                        const item = /** @type {Record<number, unknown>} */ (nodes)[i];
                        if (isStillOwned && !isStillOwned()) return [];
                        list.push(item);
                    } catch {
                        // Skip unreadable radio slot.
                        if (isStillOwned && !isStillOwned()) return [];
                    }
                }
            }
        }
        if (isStillOwned && !isStillOwned()) return [];
        return /** @type {FormControl[]} */ (/** @type {unknown} */ (list.filter((node) => isNonArrayObject(node))));
    } catch {
        return [];
    }
}

/**
 * @param {() => boolean} [isStillOwned]
 * @returns {string}
 */
function getSelectedResponseModality(isStillOwned) {
    let selectedValue = "VIDEO";
    if (isStillOwned && !isStillOwned()) return selectedValue;
    const radios = getResponseModalityRadios(isStillOwned);
    if (isStillOwned && !isStillOwned()) return selectedValue;
    for (const radioButton of radios) {
        if (isStillOwned && !isStillOwned()) return selectedValue;
        try {
            const checked = radioButton.checked;
            if (isStillOwned && !isStillOwned()) return selectedValue;
            if (!checked) continue;
            const value = radioButton.value;
            if (isStillOwned && !isStillOwned()) return selectedValue;
            if (typeof value === "string") {
                const trimmed = value.trim();
                if (trimmed) {
                    selectedValue = trimmed;
                    break;
                }
            }
        } catch {
            // Skip radio controls whose checked/value getters throw.
            if (isStillOwned && !isStillOwned()) return selectedValue;
        }
    }
    return selectedValue;
}

// --- Live API Response Coordinator ---
/**
 * Reads a property without letting a throwing getter escape.
 * @param {unknown} obj
 * @param {string} key
 * @param {unknown} [fallback]
 * @returns {unknown}
 */
function readProp(obj, key, fallback = undefined) {
    if (obj == null) return fallback;
    try {
        return /** @type {Record<string, unknown>} */ (obj)[key];
    } catch {
        return fallback;
    }
}

/**
 * Reads a property on `obj`, distinguishing a readable `undefined` value
 * (`{ ok: true, value: undefined }`) from a throwing getter (`{ ok: false, value: undefined }`).
 * @param {unknown} obj
 * @param {string} key
 * @returns {{ ok: boolean, value: unknown }}
 */
function tryReadProp(obj, key) {
    if (obj == null) return { ok: true, value: undefined };
    try {
        return { ok: true, value: /** @type {Record<string, unknown>} */ (obj)[key] };
    } catch {
        return { ok: false, value: undefined };
    }
}

/**
 * Suppresses an unhandled rejection on a native Promise without reading its
 * `.then` property (which may throw or trigger side effects on a hostile or
 * superseded thenable), retrying once on catch when a one-shot throwing
 * `.constructor` getter succeeds on read #2 (and likewise for any chained
 * species Promise). When `onAfterThen` is provided, invokes it after each
 * `Promise.prototype.then` call so callers can observe state changes caused by
 * `.constructor` / `[Symbol.species]` before any subsequent suppression call
 * can bounce state back. Returns `true` when `value` was handled as a native
 * Promise.
 * @param {unknown} value
 * @param {(() => unknown) | null} [onAfterThen=null]
 * @returns {boolean}
 */
function suppressScriptNativePromiseRejection(value, onAfterThen = null) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) {
        return false;
    }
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
function attachScriptNativePromiseHandlers(target, onFulfilled, onRejected, options = null) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) {
        return false;
    }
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
            suppressScriptNativePromiseRejection(chained, onAfterAttach);
        }
        return true;
    }
    return false;
}

/**
 * Calls `console[method](...args)` on a best-effort basis without letting a
 * missing, non-object, or throwing `console` / method abort callers or teardown.
 * @param {"log" | "warn" | "error"} method
 * @param {...unknown} args
 */
function callScriptConsoleQuietly(method, ...args) {
    try {
        const consoleObj = console;
        if (!consoleObj || (typeof consoleObj !== "object" && typeof consoleObj !== "function")) {
            return;
        }
        const fn = consoleObj[method];
        if (typeof fn === "function") {
            suppressScriptNativePromiseRejection(fn.apply(consoleObj, args));
        }
    } catch {
        // Best effort; ignore missing or throwing console methods.
    }
}

/** @param {...unknown} args */
function logScriptQuietly(...args) {
    callScriptConsoleQuietly("log", ...args);
}

/** @param {...unknown} args */
function warnScriptQuietly(...args) {
    callScriptConsoleQuietly("warn", ...args);
}

/** @param {...unknown} args */
function errorScriptQuietly(...args) {
    callScriptConsoleQuietly("error", ...args);
}

/**
 * Returns `true` when `then` is the native `Promise.prototype.then` from a
 * `Promise.prototype` on `target`'s prototype chain without invoking getters.
 * @param {unknown} target
 * @param {unknown} then
 * @returns {boolean}
 */
function isCrossRealmNativeScriptPromiseThen(target, then) {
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
 * Returns `true` when `target` may have a callable `.then` property (an own or
 * inherited function value or getter, a deep prototype chain, or a hostile/
 * revoked Proxy) without invoking any `.then` getter. Returns `false` when
 * `target` has no `.then` descriptor on its prototype chain or its nearest
 * `.then` descriptor is a non-function data property or setter-only accessor.
 * @param {unknown} target
 * @returns {boolean}
 */
function hasPossibleScriptThenProperty(target) {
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
 * Awaits a thenable only while the caller still owns the operation, without
 * reading `.then` after supersession or leaking native Promise rejections
 * when `.then` is missing, throwing, or superseded. Resolves to `{ value }`
 * so plain objects and revoked Proxies are never passed back through
 * `Promise.resolve()` (which would re-read `.then` a second time).
 * When `options.fallbackNativePromise` is true and a native Promise's own
 * `.then` is not callable, awaits its real settlement via
 * `Promise.prototype.then` instead of resolving to `{ value: undefined }`.
 * When `options.settleSupersededNativePromise` is true and the value is
 * superseded, native Promises still settle via `Promise.prototype.then` so
 * callers can await late cleanup without reading `.then`.
 * When `options.onSupersededValue` is provided and an abandoned or superseded
 * native Promise or custom thenable resolves to a value, invokes it on a
 * best-effort basis so callers can clean up late resources (e.g. MediaStreams
 * or screen captures).
 * @param {unknown} value
 * @param {() => boolean} isOwned
 * @param {{fallbackNativePromise?: boolean, settleSupersededNativePromise?: boolean, onSupersededValue?: ((resolved: unknown) => void) | null}} [options]
 * @returns {Promise<{value: unknown, superseded?: boolean}>}
 */
function awaitOwnedValue(value, isOwned, options) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) {
        return Promise.resolve({ value });
    }
    const onSupersededValue =
        options && typeof options.onSupersededValue === "function" ? options.onSupersededValue : null;
    /** @type {Set<unknown> | null} */
    const cleanedSupersededValues = onSupersededValue ? new Set() : null;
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
     * Best-effort invocation of `onSupersededValue` for an abandoned non-Promise
     * value resolved from a custom thenable or native Promise.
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
            attachScriptNativePromiseHandlers(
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
            attachScriptNativePromiseHandlers(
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
        return suppressScriptNativePromiseRejection(target, onAfterThen);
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
            if (!cleanupAbandonedNative(current) && (fromFinish || !hasPossibleScriptThenProperty(current))) {
                cleanupNonNativeResolved(current);
            }
            return Promise.reject(error);
        }
        if (!owned) {
            return settleSuperseded(current, fromFinish || !hasPossibleScriptThenProperty(current));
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
            if (!stillOwned) {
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
                if (!stillOwned) {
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
        const isNativeThen = then === Promise.prototype.then || isCrossRealmNativeScriptPromiseThen(current, then);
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
                attachScriptNativePromiseHandlers(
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
            if (!stillOwned) {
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
                            suppressScriptNativePromiseRejection(chainedSuperseded);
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
             * superseded, while leaving active values from delegating spies
             * untouched.
             * @param {unknown} target
             * @param {(() => unknown) | null} [onAfterAttach=observeSupersededQuietly]
             * @returns {boolean}
             */
            const watchAbandonedNative = (target, onAfterAttach = observeSupersededQuietly) => {
                const observer = typeof onAfterAttach === "function" ? onAfterAttach : observeSupersededQuietly;
                if (
                    onSupersededValue &&
                    attachScriptNativePromiseHandlers(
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
                return suppressScriptNativePromiseRejection(target, observer);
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
                        if (!stillOwned) {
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
                            suppressScriptNativePromiseRejection(chainedNested);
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
                if (!stillOwned) {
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
                    if (!stillOwned) {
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
                        suppressScriptNativePromiseRejection(chained);
                    }
                    return;
                }
            }
            if (isDeferredOwnershipError()) {
                flushDeferredSyncOutcome(false);
                watchAbandonedNative(current);
                if (chained !== current) {
                    suppressScriptNativePromiseRejection(chained);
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
                        suppressScriptNativePromiseRejection(chained);
                    }
                    if (!flushDeferredSyncOutcome(false)) {
                        watchAbandonedNative(current);
                    }
                    return;
                }
                const cleanupState = createCleanupOwnershipObserver();
                watchAbandonedNative(current, cleanupState.observe);
                if (chained !== current) {
                    suppressScriptNativePromiseRejection(chained, cleanupState.observe);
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
                suppressScriptNativePromiseRejection(chained, observeSupersededQuietly);
            }
        });
    };
    return awaitValue(value, null, false);
}

/**
 * Attaches a rejection handler to a thenable (or native Promise with a
 * non-function `.then`) only while the caller still owns the operation,
 * falling back to native `Promise.prototype.then` suppression when superseded
 * or when reading/invoking `.then` throws. Isolates throwing or
 * asynchronously rejecting `onRejected` handlers and suppresses any rejected
 * native Promise returned by `.then()`.
 * @param {unknown} result
 * @param {() => boolean} isOwned
 * @param {(error: unknown) => unknown} [onRejected]
 */
function attachOwnedRejectionHandler(result, isOwned, onRejected = () => {}) {
    if (!result || (typeof result !== "object" && typeof result !== "function")) {
        return;
    }
    let supersededDuringAttach = false;
    let ownershipFailed = false;
    /** @type {unknown} */
    let ownershipError;
    let attachedNative = false;
    const checkAttachOwned = () => {
        if (ownershipFailed || supersededDuringAttach) return false;
        try {
            const stillOwned = Boolean(isOwned());
            if (!stillOwned) {
                supersededDuringAttach = true;
            }
            return stillOwned;
        } catch (error) {
            ownershipFailed = true;
            ownershipError = error;
            return false;
        }
    };
    const observeAttachSuperseded = () => {
        if (supersededDuringAttach) return;
        try {
            if (!isOwned()) {
                supersededDuringAttach = true;
            }
        } catch {
            // Best-effort sticky latch before suppression.
        }
    };
    /** @param {unknown} error */
    const handleRejection = (error) => {
        if (supersededDuringAttach || ownershipFailed) return;
        if (typeof onRejected !== "function") return;
        try {
            suppressScriptNativePromiseRejection(onRejected(error));
        } catch {
            // Best effort; ignore throwing rejection handlers.
        }
    };
    try {
        if (!isOwned()) {
            suppressScriptNativePromiseRejection(result);
            return;
        }
        let then;
        try {
            then = /** @type {{then?: unknown}} */ (result).then;
        } catch (error) {
            if (!isOwned()) {
                suppressScriptNativePromiseRejection(result);
                return;
            }
            throw error;
        }
        if (!isOwned()) {
            suppressScriptNativePromiseRejection(result);
            return;
        }
        const isNativeThen =
            typeof then === "function" &&
            (then === Promise.prototype.then || isCrossRealmNativeScriptPromiseThen(result, then));
        if (isNativeThen) {
            /** @type {unknown} */
            let attachError;
            let hasAttachError = false;
            if (
                !attachScriptNativePromiseHandlers(result, () => {}, handleRejection, {
                    shouldRetry: checkAttachOwned,
                    onAfterAttach: checkAttachOwned,
                    onError: (error) => {
                        hasAttachError = true;
                        attachError = error;
                    },
                })
            ) {
                if (ownershipFailed) {
                    throw ownershipError;
                }
                if (supersededDuringAttach) {
                    suppressScriptNativePromiseRejection(result);
                    return;
                }
                if (!isOwned()) {
                    suppressScriptNativePromiseRejection(result);
                    return;
                }
                throw hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers");
            }
            attachedNative = true;
            if (ownershipFailed) {
                throw ownershipError;
            }
        } else if (typeof then === "function") {
            let chained;
            try {
                chained = then.call(result, () => {}, handleRejection);
            } catch (error) {
                if (!isOwned()) {
                    suppressScriptNativePromiseRejection(result);
                    return;
                }
                throw error;
            }
            observeAttachSuperseded();
            suppressScriptNativePromiseRejection(result, observeAttachSuperseded);
            if (chained !== result) {
                suppressScriptNativePromiseRejection(chained, observeAttachSuperseded);
            }
        } else {
            if (
                !attachScriptNativePromiseHandlers(result, () => {}, handleRejection, {
                    shouldRetry: checkAttachOwned,
                    onAfterAttach: checkAttachOwned,
                })
            ) {
                if (ownershipFailed) {
                    throw ownershipError;
                }
                // Non-Promise value or hostile constructor: fall back to no-op suppression.
                observeAttachSuperseded();
                suppressScriptNativePromiseRejection(result);
            } else {
                attachedNative = true;
                if (ownershipFailed) {
                    throw ownershipError;
                }
            }
        }
    } catch (error) {
        if (!attachedNative) {
            suppressScriptNativePromiseRejection(result);
        }
        throw error;
    }
}

/**
 * Reads a string property and returns it trimmed, or "" if missing/non-string/throwing.
 * @param {unknown} obj
 * @param {string} key
 * @returns {string}
 */
function readTrimmedString(obj, key) {
    const value = readProp(obj, key);
    return typeof value === "string" ? value.trim() : "";
}

/**
 * Safely checks whether a value is an array without throwing on revoked Proxies.
 * @param {unknown} value
 * @returns {boolean}
 */
function isArrayValue(value) {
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
 * @returns {value is Record<string, unknown>}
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
 * Reads an array-like object's `.length` once and returns a validated
 * non-negative integer, or 0 if missing/invalid/throwing.
 * @param {unknown} items
 * @returns {number}
 */
function arrayLength(items) {
    const length = readProp(items, "length");
    return typeof length === "number" && Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
}

/**
 * @param {unknown} [api]
 * @returns {boolean}
 */
function isWebRtcTransport(api) {
    const currentApi = arguments.length > 0 ? api : readProp(AppState, "geminiLiveApi");
    return readProp(currentApi, "transportMode") === "webrtc";
}

let voiceActivityGeneration = 0;

function handleReceiveResponse(messageResponse) {
    if (!messageResponse || typeof messageResponse !== "object") return;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isSameSession = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    let messageType;
    try {
        messageType = messageResponse.type;
    } catch (error) {
        if (isSameSession()) {
            errorScriptQuietly("Failed to read message response type:", error);
        }
        return;
    }
    if (!isSameSession()) return;
    switch (messageType) {
        case "SETUP COMPLETE": {
            const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
            if (!isSameSession()) break;
            const transport = isWebRtcTransport(api) ? "WebRTC" : "WebSocket";
            if (!isSameSession()) break;
            // The server's session ID finds this session in server-side logs.
            const sessionId = readTrimmedString(messageResponse, "sessionId");
            if (!isSameSession()) break;
            const session = sessionId ? `, session ${sessionId}` : "";
            const resolvedModel = readTrimmedString(api, "resolvedModel");
            if (!isSameSession()) break;
            let model = resolvedModel;
            if (!model) {
                model = readTrimmedString(api, "model") || "unknown model";
                if (!isSameSession()) break;
            }
            const endPoint = readTrimmedString(api, "endPoint") || "unknown endpoint";
            if (!isSameSession()) break;
            runCleanupStep(
                "report setup complete in chat",
                () => newSystemMessage(`Setup complete: ${model} on ${endPoint} over ${transport}${session}.`),
                isSameSession
            );
            if (!isSameSession()) break;
            setOwnedText(AppUI, "server-session-id", sessionId || "--", isSameSession);
            if (!isSameSession()) break;
            startConnectionTimer();
            break;
        }
        case "GENERATION_STARTED": {
            // Over WebRTC without output transcripts, this is the only sign
            // of the response the client sees (audio arrives over RTP).
            const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
            if (!isSameSession()) break;
            const isWebRtc = isWebRtcTransport(api);
            if (!isSameSession()) break;
            const shouldMarkResponse = isWebRtc && !readProp(api, "enableOutputTranscript");
            if (!isSameSession()) break;
            if (shouldMarkResponse) {
                markModelResponse("generation start");
                if (!isSameSession()) break;
            }
            closeTranscriptLine("input");
            if (!isSameSession()) break;
            setModelSpeaking(true);
            break;
        }
        case "AUDIO": {
            const audioData = readTrimmedString(messageResponse, "data");
            if (!audioData || !isSameSession()) break;
            markModelResponse();
            if (!isSameSession()) break;
            setModelSpeaking(true);
            if (!isSameSession()) break;
            if (isWebRtcTransport() || !isSameSession()) {
                break;
            }
            const audioOutput = /** @type {LiveAudioOutputManager | null | undefined} */ (
                readProp(AppState, "liveAudioOutputManager")
            );
            if (!isSameSession()) break;
            if (audioOutput) {
                try {
                    const playAudioChunk = audioOutput.playAudioChunk;
                    if (isSameSession() && typeof playAudioChunk === "function") {
                        playAudioChunk.call(audioOutput, audioData);
                    }
                } catch (error) {
                    if (isSameSession()) {
                        errorScriptQuietly("Failed to play audio chunk:", error);
                    }
                }
            }
            break;
        }
        case "VIDEO": {
            if (isWebRtcTransport() || !isSameSession()) {
                break;
            }
            const videoOutput = /** @type {LiveVideoOutputManager | null | undefined} */ (
                readProp(AppState, "liveVideoOutputManager")
            );
            if (!isSameSession()) break;
            if (videoOutput) {
                try {
                    const playVideoChunk = videoOutput.playVideoChunk;
                    if (isSameSession() && typeof playVideoChunk === "function") {
                        const videoData = messageResponse.data;
                        if (!isSameSession()) break;
                        const rawMimeType = readProp(messageResponse, "mimeType");
                        if (!isSameSession()) break;
                        playVideoChunk.call(
                            videoOutput,
                            videoData,
                            typeof rawMimeType === "string" ? rawMimeType : ""
                        );
                    }
                } catch (error) {
                    if (isSameSession()) {
                        errorScriptQuietly("Failed to play video chunk:", error);
                    }
                }
            }
            break;
        }
        case "TEXT": {
            const textData = readProp(messageResponse, "data");
            if (!isSameSession()) break;
            if (typeof textData === "string" && textData) {
                markModelResponse();
                if (!isSameSession()) break;
                closeTranscriptLine("input");
                if (!isSameSession()) break;
                setModelSpeaking(true);
                if (!isSameSession()) break;
                // Model text is exact, unlike transcripts; leave its spacing alone.
                runCleanupStep(
                    "append model text to chat",
                    () => appendTranscript("output", textData, { fixSpacing: false }),
                    isSameSession
                );
            }
            break;
        }
        case "RESUMPTION": {
            const handle = readTrimmedString(messageResponse, "data");
            if (!handle || !isSameSession()) break;
            logScriptQuietly("Resumption handle received: ", handle);
            if (!isSameSession()) break;
            const enableResumption = AppUI.getControl("resumption");
            if (!isSameSession()) break;
            if (enableResumption) {
                try {
                    enableResumption.checked = true;
                } catch (error) {
                    if (isSameSession()) {
                        errorScriptQuietly("Failed to enable resumption checkbox:", error);
                    }
                }
                if (!isSameSession()) break;
            }

            const resumptionHandle = AppUI.getControl("handle");
            if (!isSameSession()) break;
            if (resumptionHandle) {
                try {
                    resumptionHandle.value = handle;
                } catch (error) {
                    if (isSameSession()) {
                        errorScriptQuietly("Failed to store resumption handle:", error);
                    }
                }
            }
            break;
        }
        case "GO_AWAY": {
            const timeLeft = readProp(messageResponse, "data");
            if (!isSameSession()) break;
            logScriptQuietly("GoAway message received. Time left: ", timeLeft);
            if (!isSameSession()) break;
            const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
            if (!isSameSession()) break;
            let action;
            try {
                const goAwayAction = api ? api.goAwayAction : null;
                if (isSameSession() && typeof goAwayAction === "function") {
                    action = goAwayAction.call(api);
                }
            } catch (error) {
                if (isSameSession()) {
                    errorScriptQuietly("Failed to determine GoAway action:", error);
                }
            }
            if (!isSameSession()) break;
            switch (action) {
                case "resume":
                    runCleanupStep(
                        "report go-away resume in chat",
                        () => newSystemMessage("Connection expiring. Reconnecting for session resumption..."),
                        isSameSession
                    );
                    if (!isSameSession()) break;
                    handleSessionResumptionReconnect();
                    break;
                case "limited":
                    runCleanupStep(
                        "report go-away limit in chat",
                        () =>
                            newErrorMessage(
                                "The server keeps closing connections, so the session won't be resumed " +
                                "again; it ends when the server closes this connection."
                            ),
                        isSameSession
                    );
                    break;
                default:
                    runCleanupStep(
                        "report go-away notice in chat",
                        () =>
                            newSystemMessage(
                                "The server will close this connection soon. Enable session resumption " +
                                "to continue the conversation on a new connection."
                            ),
                        isSameSession
                    );
            }
            break;
        }
        case "INPUT_TRANSCRIPTION": {
            const inputText = readProp(messageResponse, "data");
            if (!isSameSession()) break;
            if (typeof inputText === "string" && inputText) {
                markUserTurnEnd("speech");
                if (!isSameSession()) break;
                runCleanupStep(
                    "append input transcript to chat",
                    () => appendTranscript("input", inputText),
                    isSameSession
                );
                if (!isSameSession()) break;
            }
            const finished = readProp(messageResponse, "finished");
            if (!isSameSession()) break;
            if (finished) closeTranscriptLine("input");
            break;
        }
        case "OUTPUT_TRANSCRIPTION": {
            const outputText = readProp(messageResponse, "data");
            if (!isSameSession()) break;
            if (typeof outputText === "string" && outputText) {
                markModelResponse();
                if (!isSameSession()) break;
                closeTranscriptLine("input");
                if (!isSameSession()) break;
                setModelSpeaking(true);
                if (!isSameSession()) break;
                runCleanupStep(
                    "append output transcript to chat",
                    () => appendTranscript("output", outputText),
                    isSameSession
                );
                if (!isSameSession()) break;
            }
            const finished = readProp(messageResponse, "finished");
            if (!isSameSession()) break;
            if (finished) closeTranscriptLine("output");
            break;
        }
        case "END_OF_TURN":
            closeTranscriptLine("output");
            if (!isSameSession()) break;
            setModelSpeaking(false);
            if (!isSameSession()) break;
            endModelResponse();
            break;
        case "INTERRUPT":
            runCleanupStep(
                "liveAudioOutputManager.clear",
                () => {
                    const audioOutput = AppState.liveAudioOutputManager;
                    if (!isSameSession()) return;
                    const clear = audioOutput ? audioOutput.clear : null;
                    if (isSameSession() && typeof clear === "function") {
                        clear.call(audioOutput);
                    }
                },
                isSameSession
            );
            if (!isSameSession()) break;
            endModelResponse();
            if (!isSameSession()) break;
            closeTranscriptLine("output");
            if (!isSameSession()) break;
            setModelSpeaking(false);
            if (!isSameSession()) break;
            runCleanupStep("report interruption in chat", () => newSystemMessage("Interrupted."), isSameSession);
            break;
        case "VAD_SIGNAL":
            logScriptQuietly("VAD signal");
            break;
        case "VOICE_ACTIVITY": {
            const activity = readProp(messageResponse, "data");
            if (!isSameSession()) break;
            if (activity === "ACTIVITY_START") {
                const activityGen = ++voiceActivityGeneration;
                const turnGen = userTurnStateGeneration;
                const micRecord = snapshotAttempt("micAttempt");
                const hasVoiceActivityScalarOwnership = () =>
                    isSameSession() &&
                    voiceActivityGeneration === activityGen &&
                    userTurnStateGeneration === turnGen;
                const isVoiceActivityOwned = () =>
                    hasVoiceActivityScalarOwnership() &&
                    !isAttemptRecordSuperseded("micAttempt", micRecord) &&
                    hasVoiceActivityScalarOwnership();
                // A frame in flight when the mic stopped or a manual turn ended
                // would clear the turn's end time and bring "hearing you" back
                // with no ACTIVITY_END to clear it (e.g. over WebRTC).
                if (!isVoiceActivityOwned() || !isMicOn() || !isVoiceActivityOwned()) break;
                const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
                if (!isVoiceActivityOwned()) break;
                const detectionDisabled = Boolean(readProp(api, "disableDetection"));
                if (!isVoiceActivityOwned()) break;
                if (!detectionDisabled || readAppStateWithFallback("userTurnActive", false)) {
                    if (!isVoiceActivityOwned()) break;
                    markUserSpeechStart();
                    if (!isVoiceActivityOwned()) break;
                    showHearingUser(true);
                }
            } else if (activity === "ACTIVITY_END") {
                const activityGen = ++voiceActivityGeneration;
                markUserTurnEnd("end of speech");
                if (!isSameSession() || voiceActivityGeneration !== activityGen) break;
                showHearingUser(false);
            }
            break;
        }
        case "FUNCTION_CALL": {
            const abortAtStart = abortFunctionCallsCount;
            const isFcSession = () => isSameSession() && abortFunctionCallsCount === abortAtStart;
            closeTranscriptLine("input");
            if (!isFcSession()) break;
            const calls = readProp(messageResponse, "data");
            if (!isFcSession()) break;
            try {
                attachOwnedRejectionHandler(handleFunctionCallRequest(calls), isFcSession, (error) => {
                    if (isFcSession()) {
                        errorScriptQuietly("Failed to handle function call request:", error);
                    }
                });
            } catch (error) {
                if (isFcSession()) {
                    errorScriptQuietly("Failed to handle function call request:", error);
                }
            }
            break;
        }
        case "FUNCTION_CALL_CANCELLATION": {
            const abortAtStart = abortFunctionCallsCount;
            const ids = readProp(messageResponse, "data");
            if (!isSameSession() || abortFunctionCallsCount !== abortAtStart) break;
            cancelFunctionCalls(ids);
            break;
        }
        case "USAGE": {
            const usage = readProp(messageResponse, "data");
            if (!isSameSession()) break;
            showUsage(usage);
            break;
        }
        default:
            warnScriptQuietly("Unhandled message type:", messageType);
            break;
    }
}

// --- Response latency ---
// Time from the end of the user's turn to the model's first audio or text.
// For speech, the end is the server's end-of-speech signal (voice activity
// detection), or else the last input transcript.
const LatencyState = {
    /** @type {number | null} */
    turnEndedAt: null,
    source: "",
    responding: false,
    // The user spoke or typed while the model was responding, so a turn end
    // recorded during this response is for the model's next one.
    speechOverModel: false,
};

// Private fallback values used when LatencyState is frozen or a field is
// non-writable / throws on write, so response-latency transitions stay accurate
// while remaining synchronized whenever LatencyState accepts writes again.
const LatencyStateFallback = {
    turnEndedAt: { active: false, value: /** @type {number | null} */ (null) },
    source: { active: false, value: "" },
    responding: { active: false, value: false },
    speechOverModel: { active: false, value: false },
};

// Monotonic per-key write generations so a superseded outer setLatencyState()
// or writeLatencyState() cannot clear or overwrite a newer re-entrant write's
// LatencyStateFallback entry.
const LatencyStateWriteGenerations = {
    turnEndedAt: 0,
    source: 0,
    responding: 0,
    speechOverModel: 0,
};

/**
 * Writes a `LatencyState` field in strict mode so frozen or non-writable
 * properties throw instead of silently dropping the update, and clears any
 * active private fallback entry on success unless a newer write superseded it.
 * @template {keyof typeof LatencyState} K
 * @param {K} key
 * @param {(typeof LatencyState)[K]} value
 */
function setLatencyState(key, value) {
    "use strict";
    const writeGen = ++LatencyStateWriteGenerations[key];
    LatencyState[key] = value;
    if (LatencyStateWriteGenerations[key] === writeGen) {
        LatencyStateFallback[key].active = false;
    }
}

/**
 * Writes a `LatencyState` field in strict mode, storing the value in
 * `LatencyStateFallback` if `LatencyState` is frozen, non-writable, or throws
 * on write. On failure, suppresses stale fallback/error logs when a newer write
 * to `key` ran re-entrantly or `isStillOwned` reports supersession.
 * @template {keyof typeof LatencyState} K
 * @param {K} key
 * @param {(typeof LatencyState)[K]} value
 * @param {string} label - Short step name for error logs.
 * @param {(() => boolean) | undefined} [isStillOwned]
 * @returns {boolean} True when the write succeeded on `LatencyState`.
 */
function writeLatencyState(key, value, label, isStillOwned) {
    const expectedGen = LatencyStateWriteGenerations[key] + 1;
    const isWriteOwned = () =>
        LatencyStateWriteGenerations[key] === expectedGen &&
        (!isStillOwned || (Boolean(isStillOwned()) && LatencyStateWriteGenerations[key] === expectedGen));
    try {
        setLatencyState(key, value);
        return true;
    } catch (error) {
        if (!isWriteOwned()) return false;
        errorScriptQuietly(`Cleanup step failed (${formatScriptLabel(label)}):`, error);
        if (!isWriteOwned()) return false;
        const entry = /** @type {{ active: boolean, value: unknown }} */ (LatencyStateFallback[key]);
        entry.active = true;
        entry.value = value;
        return false;
    }
}

/**
 * Reads a `LatencyState` field, preferring `LatencyStateFallback` when the most
 * recent write to `LatencyState[key]` failed.
 * @template {keyof typeof LatencyState} K
 * @param {K} key
 * @param {(typeof LatencyState)[K]} defaultValue
 * @returns {(typeof LatencyState)[K]}
 */
function readLatencyState(key, defaultValue) {
    const entry = LatencyStateFallback[key];
    if (entry.active) {
        return /** @type {(typeof LatencyState)[K]} */ (entry.value);
    }
    return /** @type {(typeof LatencyState)[K]} */ (readProp(LatencyState, key, defaultValue));
}

// How exact each turn end is. A less exact one doesn't move a turn end already
// recorded: transcripts trail the end of speech, and with manual activity the
// server echoes ACTIVITY_END ~200 ms after the Done speaking click.
const TURN_END_RANK = { speech: 0, "end of speech": 1, "end of turn": 2, text: 2 };
const TURN_END_LABELS = {
    text: "after text",
    speech: "after last transcript",
    "end of speech": "after end of speech",
    "end of turn": "after Done speaking",
};

/**
 * Reads `performance.now()` safely with single bound lookups, returning `NaN`
 * when `performance` or `performance.now` is missing, non-function, or throws.
 * @returns {number}
 */
function readPerformanceNow() {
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

let latencyStateGeneration = 0;

/**
 * Records (or moves) the end of the user's turn. Once the model is answering,
 * turn ends (trailing transcripts, an echoed ACTIVITY_END) belong to the turn
 * it is answering and are ignored, unless the user spoke again over it.
 * With `force` (a typed message) the turn end is always recorded; over the
 * model's answer it counts for the model's next response, like speech over it.
 * @param {string} source
 * @param {{force?: boolean}|null} [options]
 */
function markUserTurnEnd(source, options) {
    if (typeof source !== "string" || !Object.hasOwn(TURN_END_RANK, source)) return;
    const genAtStart = latencyStateGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    let ownedGen = genAtStart;
    const isStillOwned = () =>
        latencyStateGeneration === ownedGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    let force = false;
    if (options && typeof options === "object") {
        try {
            force = Boolean(options.force);
        } catch {
            force = false;
        }
        if (!isStillOwned()) return;
    }
    const responding = Boolean(readLatencyState("responding", false));
    if (!isStillOwned()) return;
    if (responding) {
        if (force) {
            ownedGen = ++latencyStateGeneration;
            writeLatencyState("speechOverModel", true, "set LatencyState.speechOverModel", isStillOwned);
            if (!isStillOwned()) return;
        } else {
            const speechOverModel = Boolean(readLatencyState("speechOverModel", false));
            if (!isStillOwned() || !speechOverModel) {
                return;
            }
        }
    }
    if (!force) {
        const incomingRank = TURN_END_RANK[source];
        const currentSource = readLatencyState("source", "");
        if (!isStillOwned()) return;
        const currentRank =
            typeof currentSource === "string" && Object.hasOwn(TURN_END_RANK, currentSource)
                ? TURN_END_RANK[currentSource]
                : -1;
        if (incomingRank < currentRank) {
            const currentTurnEndedAt = readLatencyState("turnEndedAt", null);
            if (!isStillOwned() || currentTurnEndedAt !== null) {
                return;
            }
        }
    }
    if (ownedGen === genAtStart) {
        ownedGen = ++latencyStateGeneration;
    }
    const now = readPerformanceNow();
    if (!isStillOwned()) return;
    if (!Number.isFinite(now)) {
        writeLatencyState("turnEndedAt", null, "clear LatencyState.turnEndedAt", isStillOwned);
        return;
    }
    writeLatencyState("turnEndedAt", now, "set LatencyState.turnEndedAt", isStillOwned);
    if (!isStillOwned()) return;
    writeLatencyState("source", source, "set LatencyState.source", isStillOwned);
}

/** The user (re)started speaking, so their turn hasn't ended yet. */
function markUserSpeechStart() {
    const ownedGen = ++latencyStateGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        latencyStateGeneration === ownedGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    writeLatencyState("turnEndedAt", null, "clear LatencyState.turnEndedAt", isStillOwned);
    if (!isStillOwned()) return;
    const responding = Boolean(readLatencyState("responding", false));
    if (!isStillOwned()) return;
    if (responding) {
        writeLatencyState("speechOverModel", true, "set LatencyState.speechOverModel", isStillOwned);
    }
}

/** The model's first response in a turn; `what` names it if not audio/text. */
function markModelResponse(what = "") {
    const genAtStart = latencyStateGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    let ownedGen = genAtStart;
    const isStillOwned = () =>
        latencyStateGeneration === ownedGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    if (readLatencyState("responding", false)) return; // A later part of the same response.
    if (!isStillOwned()) return;
    ownedGen = ++latencyStateGeneration;
    writeLatencyState("responding", true, "set LatencyState.responding", isStillOwned);
    if (!isStillOwned()) return;
    writeLatencyState("speechOverModel", false, "clear LatencyState.speechOverModel", isStillOwned);
    if (!isStillOwned()) return;
    const turnEndedAt = readLatencyState("turnEndedAt", null);
    if (!isStillOwned() || turnEndedAt === null) return;
    writeLatencyState("turnEndedAt", null, "clear LatencyState.turnEndedAt", isStillOwned);
    if (!isStillOwned()) return;
    const now = readPerformanceNow();
    if (!isStillOwned()) return;
    const elapsedMs = typeof turnEndedAt === "number" ? now - turnEndedAt : NaN;
    const ms = Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : 0;
    const rawSource = readLatencyState("source", "");
    if (!isStillOwned()) return;
    const source = typeof rawSource === "string" ? rawSource : "";
    const after = Object.hasOwn(TURN_END_LABELS, source) ? TURN_END_LABELS[source] : "";
    const whatText = typeof what === "string" ? what : "";
    const text = `${ms.toLocaleString()} ms${after ? ` ${after}` : ""}${whatText ? ` (to ${whatText})` : ""}`;
    setOwnedText(AppUI, "response-latency", text, isStillOwned);
}

function resetLatencyTurn() {
    const ownedGen = ++latencyStateGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        latencyStateGeneration === ownedGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    writeLatencyState("turnEndedAt", null, "clear LatencyState.turnEndedAt", isStillOwned);
    if (!isStillOwned()) return;
    writeLatencyState("responding", false, "clear LatencyState.responding", isStillOwned);
    if (!isStillOwned()) return;
    writeLatencyState("speechOverModel", false, "clear LatencyState.speechOverModel", isStillOwned);
}

/**
 * The model's response ended (turn complete or interrupted). Speech over it
 * that already ended is the turn the next response answers, e.g. with
 * interruption off, or when ACTIVITY_END arrives before INTERRUPT.
 */
function endModelResponse() {
    const ownedGen = ++latencyStateGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        latencyStateGeneration === ownedGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const speechOverModel = Boolean(readLatencyState("speechOverModel", false));
    if (!isStillOwned()) return;
    if (!speechOverModel) {
        writeLatencyState("turnEndedAt", null, "clear LatencyState.turnEndedAt", isStillOwned);
        if (!isStillOwned()) return;
    }
    writeLatencyState("responding", false, "clear LatencyState.responding", isStillOwned);
    if (!isStillOwned()) return;
    writeLatencyState("speechOverModel", false, "clear LatencyState.speechOverModel", isStillOwned);
}

// --- Connection age ---
// Time since the current connection was set up (reset by resumption). The
// server sends GoAway based on connection age, so this helps when testing it.
/** @type {number | null} */
let connectionTimer = null;
let connectionTimerGeneration = 0;

/** @param {number | null | undefined} timer */
function clearConnectionTimerHandle(timer) {
    if (timer !== null && timer !== undefined) {
        try {
            clearInterval(timer);
        } catch {
            // Best effort; continue teardown or timer restart even if clearInterval throws.
        }
    }
}

function startConnectionTimer() {
    const stopGenBefore = connectionTimerGeneration;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    stopConnectionTimer();
    if (
        connectionTimerGeneration !== stopGenBefore + 1 ||
        endSessionCount !== sessionAtStart ||
        resumeAttempt !== resumeAtStart
    ) {
        return;
    }
    const generation = connectionTimerGeneration;
    const isCurrent = () =>
        connectionTimerGeneration === generation &&
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart;
    let timerDisarmed = false;
    const isTimerTickCurrent = () => !timerDisarmed && isCurrent();
    let startedAt = readPerformanceNow();
    if (!isCurrent()) return;
    const tick = () => {
        if (!isTimerTickCurrent()) return;
        const now = readPerformanceNow();
        if (!isTimerTickCurrent()) return;
        if (!Number.isFinite(startedAt) && Number.isFinite(now)) {
            startedAt = now;
        }
        const elapsedMs = Number.isFinite(startedAt) && Number.isFinite(now) ? now - startedAt : NaN;
        const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
        setOwnedText(
            AppUI,
            "connection-age",
            `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
            isTimerTickCurrent
        );
    };
    tick();
    if (!isCurrent()) return;
    /** @type {number | null} */
    let timer;
    try {
        timer = setInterval(tick, 1000);
    } catch (error) {
        timerDisarmed = true;
        if (isCurrent()) {
            errorScriptQuietly("Failed to start connection timer:", error);
            if (isCurrent()) {
                connectionTimer = null;
            }
        }
        return;
    }
    if (!isCurrent()) {
        timerDisarmed = true;
        clearConnectionTimerHandle(timer);
        return;
    }
    connectionTimer = timer;
}

function stopConnectionTimer() {
    connectionTimerGeneration += 1;
    const timer = connectionTimer;
    connectionTimer = null;
    clearConnectionTimerHandle(timer);
}

/**
 * Reads a non-negative finite token count from a usage payload.
 * @param {Record<string, unknown>} usage
 * @param {string} camelKey
 * @param {string} snakeKey
 * @param {(() => boolean) | undefined} [isStillOwned]
 * @returns {number}
 */
function readUsageCount(usage, camelKey, snakeKey, isStillOwned) {
    for (const key of [camelKey, snakeKey]) {
        if (isStillOwned && !isStillOwned()) return 0;
        let value;
        try {
            value = usage[key];
        } catch {
            continue;
        }
        if (isStillOwned && !isStillOwned()) return 0;
        if (value != null) {
            return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
        }
    }
    return 0;
}

let usageDisplayGeneration = 0;

function showUsage(usage) {
    if (!isNonArrayObject(usage)) return;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const usageGen = ++usageDisplayGeneration;
    const isStillOwned = () =>
        usageDisplayGeneration === usageGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const prompt = readUsageCount(usage, "promptTokenCount", "prompt_token_count", isStillOwned);
    if (!isStillOwned()) return;
    const total = readUsageCount(usage, "totalTokenCount", "total_token_count", isStillOwned);
    if (!isStillOwned()) return;
    const text = `${prompt.toLocaleString()} in / ${total.toLocaleString()} total`;
    if (!isStillOwned()) return;
    setOwnedText(AppUI, "usage-tokens", text, isStillOwned);
}

async function handleSessionResumptionReconnect() {
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtEntry = resumeAttempt;
    const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (
        !api ||
        endSessionCount !== sessionAtStart ||
        connectAttempt !== connectAtStart ||
        resumeAttempt !== resumeAtEntry
    ) {
        return;
    }

    const attempt = ++resumeAttempt;
    const isSessionCountersCurrent = () =>
        endSessionCount === sessionAtStart && connectAttempt === connectAtStart && attempt === resumeAttempt;
    const isSessionUnended = () => {
        if (!isSessionCountersCurrent()) {
            return false;
        }
        try {
            const matchesApi = AppState.geminiLiveApi === api;
            return isSessionCountersCurrent() && matchesApi;
        } catch {
            // Best effort; still recover the stuck UI if AppState.geminiLiveApi throws.
            return isSessionCountersCurrent();
        }
    };
    const reportResumeFailure = (
        /** @type {string} */ message,
        modalOpenBefore = modalOpenAttemptCount,
        dialogGenBefore = showModalGeneration
    ) => {
        if (!isSessionUnended()) return;
        endSession();
        const isPostEndOwned = () =>
            endSessionCount === sessionAtStart + 1 &&
            connectAttempt === connectAtStart &&
            attempt === resumeAttempt;
        if (!isPostEndOwned()) {
            return;
        }
        runCleanupStep("report resume error in chat", () => newErrorMessage(message), isPostEndOwned);
        if (
            !isPostEndOwned() ||
            modalOpenAttemptCount !== modalOpenBefore ||
            showModalGeneration !== dialogGenBefore
        ) {
            return;
        }
        AppUI.showModal(message);
    };
    let resumeFn;
    let resumptionHandle;
    try {
        abortPendingFunctionCalls("replaced");
        if (!isSessionUnended()) return;
        setAppStatus("connecting");
        if (!isSessionUnended()) return;
        // The age is the old connection's, which is being dropped; the new one's
        // starts at its SETUP COMPLETE.
        stopConnectionTimer();
        if (!isSessionUnended()) return;
        setOwnedText(AppUI, "connection-age", "--", isSessionUnended);
        if (!isSessionUnended()) return;
        closeTranscriptLine("input");
        if (!isSessionUnended()) return;
        closeTranscriptLine("output");
        if (!isSessionUnended()) return;
        setUserTurnActive(false); // The new session never saw activity_start.
        if (!isSessionUnended()) return;
        cancelTurnStart(); // A "Start speaking" waiting on the mic belongs to the old connection.
        if (!isSessionUnended()) return;
        // The new connection has no audio stream yet.
        writeAppStateWithFallback("wsAudioStreamActive", false, "clear wsAudioStreamActive", isSessionUnended);
        if (!isSessionUnended()) return;
        showHearingUser(false); // Nor the speech: its ACTIVITY_END won't come.
        if (!isSessionUnended()) return;
        resetLatencyTurn();
        if (!isSessionUnended()) return;
        if (api.transportMode !== "webrtc") {
            if (!isSessionUnended()) return;
            const videoOutput = /** @type {LiveVideoOutputManager | null | undefined} */ (
                readProp(AppState, "liveVideoOutputManager")
            );
            if (!isSessionUnended()) return;
            const initMediaSource = videoOutput?.initMediaSource;
            if (!isSessionUnended()) return;
            if (typeof initMediaSource === "function") {
                // The new connection streams a new MP4, which needs a fresh MediaSource.
                initMediaSource.call(videoOutput);
            }
        }
        if (!isSessionUnended()) return;
        resumeFn = api.resume;
        if (!isSessionUnended()) return;
        if (typeof resumeFn !== "function") {
            throw new Error("Live API client cannot resume");
        }
        resumptionHandle = api.latestResumptionHandle;
        if (!isSessionUnended()) return;
    } catch (error) {
        if (!isSessionUnended()) return;
        const modalOpenBeforeError = modalOpenAttemptCount;
        const dialogGenBeforeError = showModalGeneration;
        errorScriptQuietly("Session resumption setup failed:", error);
        if (!isSessionUnended()) return;
        const message = `Could not resume the session: ${errorReason(error)}`;
        if (isSessionUnended()) {
            let callbackRunning = false;
            try {
                const onErrorMessage = api.onErrorMessage;
                if (isSessionUnended() && typeof onErrorMessage === "function") {
                    callbackRunning = true;
                    const result = /** @type {unknown} */ (onErrorMessage.call(api, message));
                    callbackRunning = false;
                    attachOwnedRejectionHandler(result, isSessionUnended, (callbackError) => {
                        errorScriptQuietly("Session resumption error callback rejected:", callbackError);
                    });
                }
            } catch (callbackError) {
                if (callbackRunning || isSessionUnended()) {
                    errorScriptQuietly("Session resumption error callback failed:", callbackError);
                }
            }
            reportResumeFailure(message, modalOpenBeforeError, dialogGenBeforeError);
        }
        return;
    }
    try {
        const resumePromise = /** @type {unknown} */ (resumeFn.call(api, resumptionHandle));
        const resumeResult = await awaitOwnedValue(resumePromise, isSessionUnended, { fallbackNativePromise: true });
        if (resumeResult.superseded) return;
    } catch (error) {
        // resume() normally reports the error and ends the session via
        // onErrorMessage(); if it rejected without ending the session (e.g.
        // non-function/throwing onErrorMessage, custom resume(), or a pre-try
        // throw), end the session and report the failure so the UI never
        // sticks in "connecting".
        if (isSessionUnended()) {
            const modalOpenBeforeError = modalOpenAttemptCount;
            const dialogGenBeforeError = showModalGeneration;
            errorScriptQuietly("Session resumption failed: ", error);
            if (!isSessionUnended()) return;
            const message = `Could not resume the session: ${errorReason(error)}`;
            reportResumeFailure(message, modalOpenBeforeError, dialogGenBeforeError);
        }
    }
}

// The simulator is a Gemini call; with BLOCKING tools the model waits for it.
const FUNCTION_RESPONSE_TIMEOUT_MS = 30000;

// Function calls waiting for or running their simulation: keyed by call ID so
// toolCallCancellation can stop specific calls (using a Set per ID so duplicate
// IDs in one batch or overlapping batches are all cancelled), plus every active
// controller (including calls without an ID) so endSession() and resume stop
// all of them. Cancellation is tracked on the entry because
// AbortController.abort() is a no-op once a call has already been aborted by
// its timeout.
/** @typedef {{controller: AbortController | null, cancelled: boolean, hasControllerError?: boolean, controllerError?: unknown}} PendingFunctionCall */
/** @type {Map<string, Set<PendingFunctionCall>>} */
const pendingFunctionCalls = new Map();
/** @type {Set<AbortController>} */
const activeFunctionCalls = new Set();
// Incremented by endSession() so an in-flight batch knows the session ended
// rather than being replaced by a resume, even if the user reconnects quickly
// or a call had already timed out before Disconnect.
let endSessionCount = 0;
let abortFunctionCallsCount = 0;
let connectAttempt = 0;
let resumeAttempt = 0;
let cameraCaptureAttempt = 0;
let screenCaptureAttempt = 0;

/** Aborts every in-flight function-simulator request for the current session. */
function abortPendingFunctionCalls(reason) {
    const abortGen = ++abortFunctionCallsCount;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isAbortOwned = () =>
        abortFunctionCallsCount === abortGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const controllers = [...activeFunctionCalls];
    activeFunctionCalls.clear();
    pendingFunctionCalls.clear();
    for (const controller of controllers) {
        if (!controller) continue;
        try {
            const abort = controller.abort;
            if (typeof abort === "function") {
                abort.call(controller, reason);
            }
        } catch (error) {
            if (isAbortOwned()) {
                errorScriptQuietly("Failed to abort pending function call:", error);
            }
        }
    }
}

/** Handles a toolCallCancellation: the calls with these IDs get no response. */
function cancelFunctionCalls(ids) {
    const sessionAtStart = endSessionCount;
    const abortAtStart = abortFunctionCallsCount;
    const resumeAtStart = resumeAttempt;
    const isSameSession = () =>
        endSessionCount === sessionAtStart &&
        abortFunctionCallsCount === abortAtStart &&
        resumeAttempt === resumeAtStart;
    if (!isArrayValue(ids) || !isSameSession()) return;
    /** @type {string[]} */
    const validIds = [];
    const idCount = arrayLength(ids);
    if (!isSameSession()) return;
    for (let i = 0; i < idCount; i++) {
        let id;
        try {
            id = ids[i];
        } catch (error) {
            if (!isSameSession()) return;
            errorScriptQuietly("Skipping malformed function call cancellation ID:", error);
            if (!isSameSession()) return;
            continue;
        }
        if (!isSameSession()) return;
        if (typeof id === "string" && id.length > 0) {
            validIds.push(id);
        }
    }
    if (!validIds.length || !isSameSession()) return;
    for (const id of validIds) {
        if (!isSameSession()) return;
        const pending = pendingFunctionCalls.get(id);
        if (!pending) continue;
        for (const call of [...pending]) {
            if (!isSameSession()) return;
            call.cancelled = true;
            if (!isSameSession()) return;
            const controller = /** @type {AbortController | null | undefined} */ (readProp(call, "controller"));
            if (!isSameSession()) return;
            if (!controller) continue;
            try {
                const abort = controller.abort;
                if (!isSameSession()) return;
                if (typeof abort === "function") {
                    abort.call(controller, "cancelled");
                }
            } catch (error) {
                if (!isSameSession()) return;
                errorScriptQuietly(`Failed to cancel function call "${id}":`, error);
            }
            if (!isSameSession()) return;
        }
    }
    if (!isSameSession()) return;
    runCleanupStep(
        "report cancelled function calls in chat",
        () => newSystemMessage("Function calls cancelled: " + validIds.join(", ")),
        isSameSession
    );
}

/**
 * Formats a function call's name for logs and chat error messages, falling back
 * to `"unknown"` when missing, blank, or non-string (preventing `TypeError` on
 * non-coercible values such as `{ toString: null }` or `Symbol`).
 * @param {unknown} rawName
 * @returns {string}
 */
function formatFunctionCallName(rawName) {
    return typeof rawName === "string" && rawName.trim() ? rawName : "unknown";
}

/**
 * Asks the backend's simulator for a function's response. Returns null if the
 * server cancelled the call or the session ended/reconnected meanwhile.
 * @param {PendingFunctionCall} call - Its controller is aborted with
 *     "cancelled", "disconnected", "replaced", or "timeout".
 */
async function simulateFunctionResponse(funcCall, sessionId, webSocket, call) {
    const startAbortCount = abortFunctionCallsCount;
    const startEndCount = endSessionCount;
    const isSessionCancelled = () =>
        abortFunctionCallsCount !== startAbortCount || endSessionCount !== startEndCount;
    const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (!api || !funcCall || !call || isSessionCancelled()) return null;
    const controller = /** @type {AbortController | null | undefined} */ (readProp(call, "controller"));
    if (!controller || isSessionCancelled()) return null;
    /** @type {number | null} */
    let timer = null;
    let timerFired = false;
    let timerDisarmed = false;
    let settled = false;
    let signal;
    let postPromise;
    let cancelledObserved = false;
    let abortedWithTimeout = false;
    const readCancelState = (activeSignal) => {
        if (cancelledObserved) {
            return { cancelled: true, reason: undefined };
        }
        const reason = readProp(activeSignal, "reason");
        const cancelled = Boolean(
            isSessionCancelled() ||
                reason === "cancelled" ||
                reason === "disconnected" ||
                reason === "replaced" ||
                readProp(call, "cancelled") ||
                isSessionCancelled()
        );
        if (cancelled) {
            cancelledObserved = true;
        }
        return { cancelled, reason };
    };
    const checkAbortedOrCancelled = (activeSignal) => {
        const state = readCancelState(activeSignal);
        if (state.cancelled) return true;
        if (abortedWithTimeout) {
            throw "timeout";
        }
        if (readProp(activeSignal, "aborted")) {
            const afterAbort = readCancelState(activeSignal);
            if (afterAbort.cancelled) return true;
            const abortReason = state.reason ?? afterAbort.reason;
            if (abortReason === "timeout") {
                abortedWithTimeout = true;
            }
            throw abortReason ?? new Error("Function call aborted");
        }
        if (readCancelState(activeSignal).cancelled) {
            return true;
        }
        if (abortedWithTimeout) {
            throw "timeout";
        }
        return false;
    };
    try {
        signal = controller.signal;
        if (checkAbortedOrCancelled(signal)) {
            return null;
        }
        /** @type {number} */
        let armedTimer;
        try {
            armedTimer = setTimeout(() => {
                if (timerDisarmed || settled) return;
                timerFired = true;
                timer = null;
                if (readCancelState(signal).cancelled) {
                    return;
                }
                abortedWithTimeout = true;
                try {
                    const abort = controller.abort;
                    if (timerDisarmed || settled || readCancelState(signal).cancelled || typeof abort !== "function") {
                        return;
                    }
                    abort.call(controller, "timeout");
                } catch (error) {
                    if (!timerDisarmed && !settled && !readCancelState(signal).cancelled) {
                        const funcName = formatFunctionCallName(readProp(funcCall, "name"));
                        if (!timerDisarmed && !settled && !readCancelState(signal).cancelled) {
                            errorScriptQuietly(`Failed to abort timed-out function call "${funcName}":`, error);
                        }
                    }
                }
            }, FUNCTION_RESPONSE_TIMEOUT_MS);
        } catch (error) {
            timerDisarmed = true;
            throw error;
        }
        if (!timerFired) {
            timer = armedTimer;
        }
        if (checkAbortedOrCancelled(signal)) {
            return null;
        }
        const sendPostRequest = api.sendPostRequest;
        if (checkAbortedOrCancelled(signal)) {
            return null;
        }
        if (typeof sendPostRequest !== "function") {
            throw new Error("Function simulator client is unavailable");
        }
        const frUrl = api.frUrl;
        if (checkAbortedOrCancelled(signal)) {
            return null;
        }
        const functionName = funcCall.name;
        if (checkAbortedOrCancelled(signal)) {
            return null;
        }
        const functionArgs = funcCall.args;
        if (checkAbortedOrCancelled(signal)) {
            return null;
        }
        postPromise = sendPostRequest.call(
            api,
            frUrl,
            {
                objective: "fr_generate",
                session_id: sessionId,
                functionName,
                functionArgs,
            },
            { signal }
        );
        const postResult = await awaitOwnedValue(postPromise, () => !checkAbortedOrCancelled(signal), {
            fallbackNativePromise: true,
        });
        if (postResult.superseded || checkAbortedOrCancelled(signal)) {
            return null;
        }
        const result = postResult.value;
        return { result };
    } catch (error) {
        timerDisarmed = true;
        const activeSignal = signal ?? readProp(controller, "signal");
        let { cancelled: cancelledBeforeSuppress, reason: reasonBeforeSuppress } = readCancelState(activeSignal);
        const observeCancelled = () => {
            const state = readCancelState(activeSignal);
            if (state.cancelled) {
                cancelledBeforeSuppress = true;
            } else if (reasonBeforeSuppress === undefined && state.reason !== undefined) {
                reasonBeforeSuppress = state.reason;
            }
        };
        suppressScriptNativePromiseRejection(postPromise, observeCancelled);
        if (cancelledBeforeSuppress) {
            return null;
        }
        const { cancelled, reason: reasonAfterSuppress } = readCancelState(activeSignal);
        const reason = reasonBeforeSuppress ?? reasonAfterSuppress;
        if (cancelled) {
            return null;
        }
        const message =
            reason === "timeout" || abortedWithTimeout
                ? `the simulator didn't answer within ${FUNCTION_RESPONSE_TIMEOUT_MS / 1000} s`
                : errorReason(error);
        if (readCancelState(activeSignal).cancelled) {
            return null;
        }
        const funcName = formatFunctionCallName(readProp(funcCall, "name"));
        if (readCancelState(activeSignal).cancelled) {
            return null;
        }
        errorScriptQuietly(`Simulating ${funcName} failed:`, error);
        if (readCancelState(activeSignal).cancelled) {
            return null;
        }
        // After a disconnect or reconnect the old session is gone; that isn't the function's fault.
        const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
        if (readCancelState(activeSignal).cancelled) {
            return null;
        }
        let sameSession = false;
        if (currentApi && currentApi === api) {
            try {
                const currentWebSocket = currentApi.webSocket;
                if (readCancelState(activeSignal).cancelled) {
                    return null;
                }
                if (currentWebSocket === webSocket) {
                    const currentSessionId = currentApi.sessionId;
                    if (readCancelState(activeSignal).cancelled) {
                        return null;
                    }
                    sameSession = currentSessionId === sessionId;
                }
            } catch (sessionError) {
                if (readCancelState(activeSignal).cancelled) {
                    return null;
                }
                errorScriptQuietly("Failed to verify function call session state:", sessionError);
            }
        }
        if (readCancelState(activeSignal).cancelled) {
            return null;
        }
        if (sameSession) {
            runCleanupStep(
                "report function error in chat",
                () => newErrorMessage(`Function ${funcName} failed: ${message}`),
                () => !readCancelState(activeSignal).cancelled
            );
            if (readCancelState(activeSignal).cancelled) {
                return null;
            }
        }
        // Answer anyway: with BLOCKING tools the model waits for a response.
        return { error: message };
    } finally {
        settled = true;
        timerDisarmed = true;
        if (!timerFired && timer !== null && timer !== undefined) {
            try {
                clearTimeout(timer);
            } catch {
                // Best effort; preserve the simulated response/error return.
            }
        }
    }
}

async function handleFunctionCallRequest(functionCalls) {
    if (!isArrayValue(functionCalls)) return;
    const endCount = endSessionCount;
    const abortCount = abortFunctionCallsCount;
    const isBatchActive = () => endSessionCount === endCount && abortFunctionCallsCount === abortCount;
    /** @type {{name: string, id: string | undefined, args: unknown}[]} */
    const validCalls = [];
    const callCount = arrayLength(functionCalls);
    for (let i = 0; i < callCount; i++) {
        if (!isBatchActive()) return;
        let name;
        let id;
        let args;
        try {
            const rawCall = functionCalls[i];
            if (!isBatchActive()) return;
            if (!rawCall || typeof rawCall !== "object" || isArrayValue(rawCall)) continue;
            const rawName = rawCall.name;
            if (!isBatchActive()) return;
            if (typeof rawName !== "string" || rawName.trim().length === 0) continue;
            name = rawName;
            const rawId = rawCall.id;
            if (!isBatchActive()) return;
            id = typeof rawId === "string" ? rawId : undefined;
            args = rawCall.args;
            if (!isBatchActive()) return;
        } catch (error) {
            if (!isBatchActive()) return;
            errorScriptQuietly("Skipping malformed function call entry:", error);
            if (!isBatchActive()) return;
            continue;
        }
        validCalls.push({ name, id, args });
    }
    if (!validCalls.length || !isBatchActive()) return;
    const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (!api || !isBatchActive()) return;
    logScriptQuietly("Function call requested: ", validCalls);
    if (!isBatchActive()) return;
    let webSocket;
    let sessionId;
    try {
        webSocket = api.webSocket;
        if (!isBatchActive()) return;
        sessionId = api.sessionId;
    } catch (error) {
        if (isBatchActive()) {
            errorScriptQuietly("Failed to read session metadata for function call:", error);
        }
        return;
    }
    if (!isBatchActive()) return;
    /** @type {PendingFunctionCall[]} */
    const calls = [];

    // Scheduling only applies to NON_BLOCKING functions.
    const toolBehavior = readProp(api, "toolBehavior");
    if (!isBatchActive()) return;
    /** @type {unknown} */
    let schedulingVal = null;
    if (toolBehavior === "NON_BLOCKING") {
        const fcScheduling = readProp(api, "fcScheduling");
        if (!isBatchActive()) return;
        schedulingVal = fcScheduling || "WHEN_IDLE";
    }
    // Sequential, since the simulator is one chat session per connection.
    const responses = [];
    try {
        for (const funcCall of validCalls) {
            if (!isBatchActive()) break;
            let argsText;
            try {
                argsText = JSON.stringify(funcCall.args || {});
            } catch {
                argsText = "{}";
            }
            if (!isBatchActive()) break;
            runCleanupStep(
                "report function call in chat",
                () => newSystemMessage(`Function call: ${funcCall.name}(${argsText})`),
                isBatchActive
            );
            if (!isBatchActive()) break;
            /** @type {AbortController | null} */
            let controller = null;
            let hasControllerError = false;
            /** @type {unknown} */
            let controllerError = undefined;
            try {
                controller = new AbortController();
            } catch (error) {
                hasControllerError = true;
                controllerError = error;
            }
            if (!isBatchActive()) break;
            /** @type {PendingFunctionCall} */
            const call = { controller, cancelled: false, hasControllerError, controllerError };
            calls.push(call);
            if (controller) {
                activeFunctionCalls.add(controller);
            }
            if (typeof funcCall.id === "string" && funcCall.id.length > 0) {
                let pending = pendingFunctionCalls.get(funcCall.id);
                if (!pending) {
                    pending = new Set();
                    pendingFunctionCalls.set(funcCall.id, pending);
                }
                pending.add(call);
            }
        }
        for (const [i, funcCall] of validCalls.entries()) {
            if (!isBatchActive()) break;
            let stillSameSocket = false;
            const currentApi = readProp(AppState, "geminiLiveApi");
            if (!isBatchActive()) break;
            if (currentApi === api) {
                try {
                    stillSameSocket = api.webSocket === webSocket && isBatchActive();
                } catch (error) {
                    if (isBatchActive()) {
                        errorScriptQuietly("Failed to check function call connection state:", error);
                    }
                }
            }
            if (!stillSameSocket) break;
            if (calls[i].cancelled) {
                continue; // Cancelled before it started.
            }
            const callSignal = readProp(calls[i].controller, "signal");
            if (!isBatchActive()) break;
            if (calls[i].cancelled || readProp(callSignal, "aborted")) {
                continue; // Cancelled before it started.
            }
            if (!isBatchActive()) break;
            if (calls[i].cancelled) {
                continue; // Cancelled before it started.
            }
            /** @type {{result?: unknown, error?: string, scheduling?: unknown} | null} */
            let response;
            if (calls[i].hasControllerError) {
                const message = errorReason(calls[i].controllerError);
                if (!isBatchActive()) break;
                if (calls[i].cancelled) continue;
                errorScriptQuietly(`Simulating ${funcCall.name} failed:`, calls[i].controllerError);
                if (!isBatchActive()) break;
                if (calls[i].cancelled) continue;
                runCleanupStep(
                    "report function error in chat",
                    () => newErrorMessage(`Function ${funcCall.name} failed: ${message}`),
                    () => isBatchActive() && !calls[i].cancelled
                );
                if (!isBatchActive()) break;
                if (calls[i].cancelled) continue;
                response = { error: message };
            } else {
                response = await simulateFunctionResponse(funcCall, sessionId, webSocket, calls[i]);
            }
            if (!isBatchActive()) break;
            if (!response || calls[i].cancelled) continue;
            if (schedulingVal) response.scheduling = schedulingVal;
            const id = typeof funcCall.id === "string" ? funcCall.id : undefined;
            responses.push({ call: calls[i], item: { id, name: funcCall.name, response } });
        }
    } finally {
        for (const [i, call] of calls.entries()) {
            const funcCall = validCalls[i];
            if (call.controller) {
                activeFunctionCalls.delete(call.controller);
            }
            if (typeof funcCall.id === "string" && funcCall.id.length > 0) {
                const pending = pendingFunctionCalls.get(funcCall.id);
                if (pending) {
                    pending.delete(call);
                    if (pending.size === 0) {
                        pendingFunctionCalls.delete(funcCall.id);
                    }
                }
            }
        }
    }
    // Calls cancelled while a later one ran aren't answered either.
    const functionResponses = responses
        .filter(({ call }) => !call.cancelled)
        .map(({ item }) => item);
    /** @type {PropertyDescriptor | null} */
    let appApiDescBefore = null;
    try {
        appApiDescBefore = Object.getOwnPropertyDescriptor(AppState, "geminiLiveApi") || null;
    } catch {
        appApiDescBefore = null;
    }
    const currentApi = isBatchActive()
        ? /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"))
        : null;
    let sameConnection = false;
    if (isBatchActive() && currentApi && currentApi === api) {
        try {
            sameConnection = currentApi.webSocket === webSocket && isBatchActive();
        } catch (error) {
            if (isBatchActive()) {
                errorScriptQuietly("Failed to verify function call connection before sending response:", error);
            }
        }
    }
    if (!currentApi || !sameConnection) {
        // The connection that made these calls has closed or been replaced;
        // the new one doesn't know their IDs.
        const disconnected = endSessionCount !== endCount;
        const allCancelled = calls.every((c) => c.cancelled);
        if (!disconnected && !allCancelled) {
            warnScriptQuietly("Dropping responses to calls from a previous connection.");
            if (endSessionCount === endCount && AppUI.isHidden("disconnected") && endSessionCount === endCount) {
                runCleanupStep(
                    "report dropped function calls in chat",
                    () =>
                        newSystemMessage(
                            "The connection was replaced while function calls were running, so their " +
                            "results weren't sent. Ask again if the model is waiting for them."
                        ),
                    () => endSessionCount === endCount
                );
            }
        }
        return;
    }
    if (!functionResponses.length) return; // All cancelled.
    const isAppApiStillOwned = () => {
        if (!isBatchActive()) return false;
        try {
            const desc = Object.getOwnPropertyDescriptor(AppState, "geminiLiveApi");
            if (desc && "value" in desc) {
                return desc.value === currentApi && isBatchActive();
            }
            if (desc && typeof desc.get !== "function") {
                return false;
            }
            if (
                desc &&
                appApiDescBefore &&
                typeof desc.get === "function" &&
                desc.get === appApiDescBefore.get
            ) {
                return isBatchActive();
            }
        } catch {
            return false;
        }
        return readProp(AppState, "geminiLiveApi") === currentApi && isBatchActive();
    };
    const isCurrentApiStillOwned = () => {
        if (!isAppApiStillOwned()) return false;
        try {
            return currentApi.webSocket === webSocket && isBatchActive();
        } catch {
            return false;
        }
    };
    try {
        const sendMessage = currentApi.sendMessage;
        if (isCurrentApiStillOwned() && typeof sendMessage === "function") {
            sendMessage.call(currentApi, { toolResponse: { functionResponses } });
        }
    } catch (error) {
        if (isCurrentApiStillOwned()) {
            errorScriptQuietly("Failed to handle function call request:", error);
        }
    }
}

// --- Chat Interface Helpers ---
const ChatState = {
    // The chat line each transcript stream is appending to, if any.
    /** @type {{input: HTMLElement | null, output: HTMLElement | null}} */
    transcriptLines: { input: null, output: null },
    // The last session's "Saved avatar video" links. Each blob URL keeps its
    // MP4 in memory until revoked, so the next Connect releases them.
    /** @type {HTMLAnchorElement[]} */
    savedVideoLinks: [],
};

// Private fallback tracking for active transcript lines when ChatState or
// ChatState.transcriptLines is frozen, non-writable, or throws on write.
const transcriptLinesFallback = {
    input: { active: false, value: /** @type {HTMLElement | null} */ (null) },
    output: { active: false, value: /** @type {HTMLElement | null} */ (null) },
};
/** @type {{input: number, output: number}} */
const transcriptStreamGeneration = { input: 0, output: 0 };
/** @type {{input: number, output: number}} */
const transcriptLineWriteGenerations = { input: 0, output: 0 };
/** @type {{input: HTMLElement | null, output: HTMLElement | null}} */
const fallbackTranscriptLines = Object.freeze({ input: null, output: null });

/**
 * Assigns `ChatState.transcriptLines` in strict mode so a frozen `ChatState`
 * or non-writable property throws instead of silently dropping the update.
 * @param {{input: HTMLElement | null, output: HTMLElement | null}} lines
 */
function setTranscriptLinesObject(lines) {
    "use strict";
    ChatState.transcriptLines = lines;
}

/**
 * Clears one or both private transcript-line fallback slots once a public write
 * to `ChatState.transcriptLines` succeeds.
 * @param {"input"|"output"} [stream]
 */
function clearTranscriptLinesFallback(stream) {
    if (stream) {
        transcriptLinesFallback[stream].active = false;
        transcriptLinesFallback[stream].value = null;
        return;
    }
    transcriptLinesFallback.input.active = false;
    transcriptLinesFallback.input.value = null;
    transcriptLinesFallback.output.active = false;
    transcriptLinesFallback.output.value = null;
}

// Private fallback tracking for saved avatar video links when ChatState or
// ChatState.savedVideoLinks is frozen/non-writable, plus a WeakSet of links
// already expired so repeated releaseSavedVideoLinks() calls cannot double-
// revoke or append "(expired)" repeatedly when clearing ChatState fails.
/** @type {HTMLAnchorElement[]} */
let savedVideoLinksFallback = [];
let savedVideoLinksGeneration = 0;
/** @type {WeakSet<object>} */
const expiredSavedVideoLinks = new WeakSet();
/** @type {WeakSet<object>} */
const revokedSavedVideoLinks = new WeakSet();
/** @type {WeakSet<object>} */
const expiringSavedVideoLinks = new WeakSet();

/**
 * Assigns `ChatState.savedVideoLinks` in strict mode so a frozen `ChatState`
 * or non-writable property throws instead of silently dropping the update.
 * @param {HTMLAnchorElement[]} links
 */
function setSavedVideoLinks(links) {
    "use strict";
    ChatState.savedVideoLinks = links;
}

const TRANSCRIPT_LABELS = { input: "You: ", output: "Gemini: " };

/**
 * @param {HTMLElement} container
 * @param {() => boolean} [isStillOwned]
 * @returns {boolean}
 */
function isScrolledToBottom(container, isStillOwned) {
    if (isStillOwned && !isStillOwned()) return false;
    try {
        const scrollHeight = container.scrollHeight;
        if (isStillOwned && !isStillOwned()) return false;
        if (typeof scrollHeight !== "number" || !Number.isFinite(scrollHeight)) return false;
        const scrollTop = container.scrollTop;
        if (isStillOwned && !isStillOwned()) return false;
        if (typeof scrollTop !== "number" || !Number.isFinite(scrollTop)) return false;
        const clientHeight = container.clientHeight;
        if (isStillOwned && !isStillOwned()) return false;
        if (typeof clientHeight !== "number" || !Number.isFinite(clientHeight)) return false;
        return scrollHeight - scrollTop - clientHeight < 24;
    } catch (error) {
        if (isStillOwned && !isStillOwned()) return false;
        errorScriptQuietly("Failed to read chat scroll position:", error);
        return false;
    }
}

/**
 * @param {HTMLElement} container
 * @param {() => boolean} [isStillOwned]
 */
function scrollToBottom(container, isStillOwned) {
    if (isStillOwned && !isStillOwned()) return;
    try {
        const scrollHeight = container.scrollHeight;
        if (isStillOwned && !isStillOwned()) return;
        container.scrollTop = scrollHeight;
    } catch (error) {
        if (isStillOwned && !isStillOwned()) return;
        errorScriptQuietly("Failed to scroll chat to bottom:", error);
    }
}

let chatAppendGeneration = 0;

/**
 * Appends a line to the chat log and keeps it scrolled to the bottom, unless
 * the user has scrolled up to read earlier messages.
 * @param {string} text
 * @param {"user"|"model"|"system"|"error"} kind
 * @param {{doc: Document, createElement: (tagName: string) => HTMLElement | null}} [dom]
 * @returns {HTMLElement|null} The new line.
 */
function addMessageToChat(text, kind = "system", dom) {
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isSameSession = () =>
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const textChat = AppUI.getElement("text-chat");
    if (!textChat || !isSameSession()) return null;

    /** @type {Document} */
    let doc;
    /** @type {(tagName: string) => HTMLElement | null} */
    let createElement;
    /** @type {(node: Node) => Node} */
    let appendChild;
    try {
        const appendFn = textChat.appendChild;
        if (!isSameSession() || typeof appendFn !== "function") return null;
        const domDoc = dom ? dom.doc : null;
        if (!isSameSession()) return null;
        const domCreateFn = dom && domDoc ? dom.createElement : null;
        if (!isSameSession()) return null;
        if (domDoc && typeof domCreateFn === "function") {
            doc = domDoc;
            createElement = domCreateFn;
        } else {
            const candidateDoc = globalThis.document;
            if (!isSameSession() || !candidateDoc) return null;
            const createFn = candidateDoc.createElement;
            if (!isSameSession() || typeof createFn !== "function") return null;
            doc = candidateDoc;
            createElement = createFn;
        }
        appendChild = appendFn;
    } catch (error) {
        if (!isSameSession()) return null;
        errorScriptQuietly("Failed to append chat message:", error);
        return null;
    }

    const atBottom = isScrolledToBottom(textChat, isSameSession);
    if (!isSameSession()) return null;
    /** @type {HTMLElement | null} */
    let line;
    try {
        line = createElement.call(doc, "p");
        if (!line || !isSameSession()) return null;
        const safeKind = typeof kind === "string" && kind.trim() ? kind : "system";
        const lineClass = `chat-line chat-${safeKind}`;
        line.className = lineClass;
        if (!isSameSession()) return null;
        line.textContent = text; // Secure against XSS
        if (!isSameSession()) return null;
        chatAppendGeneration++;
        appendChild.call(textChat, line);
    } catch (error) {
        if (!isSameSession()) return null;
        errorScriptQuietly("Failed to append chat message:", error);
        return null;
    }
    if (atBottom && isSameSession()) {
        scrollToBottom(textChat, isSameSession);
    }
    return line;
}

let systemMessageGeneration = 0;

function newSystemMessage(message) {
    // Collapse repeats (e.g. several interruptions in a row) into a count.
    const sysGen = ++systemMessageGeneration;
    const chatAppendAtStart = chatAppendGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        systemMessageGeneration === sysGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const textChat = AppUI.getElement("text-chat");
    if (!isStillOwned()) return null;
    try {
        const last = /** @type {HTMLElement | null} */ (textChat && textChat.lastElementChild);
        if (!isStillOwned()) return null;
        if (chatAppendGeneration === chatAppendAtStart) {
            const classList = last?.classList;
            if (!isStillOwned()) return null;
            const contains = classList?.contains;
            if (!isStillOwned()) return null;
            if (
                last &&
                classList &&
                typeof contains === "function" &&
                contains.call(classList, "chat-system")
            ) {
                if (!isStillOwned()) return null;
                if (chatAppendGeneration === chatAppendAtStart) {
                    const dataset = last.dataset;
                    if (!isStillOwned()) return null;
                    if (dataset && dataset.message === message) {
                        if (!isStillOwned()) return null;
                        if (chatAppendGeneration === chatAppendAtStart) {
                            const rawCountValue = /** @type {unknown} */ (dataset.count);
                            if (!isStillOwned()) return null;
                            if (chatAppendGeneration === chatAppendAtStart) {
                                const rawCount =
                                    typeof rawCountValue === "number"
                                        ? rawCountValue
                                        : typeof rawCountValue === "string" && rawCountValue.trim() !== ""
                                          ? Number(rawCountValue)
                                          : NaN;
                                const prevCount =
                                    Number.isSafeInteger(rawCount) && rawCount >= 1 ? rawCount : 1;
                                const nextCount = prevCount + 1;
                                dataset.count = String(nextCount);
                                if (!isStillOwned()) return last;
                                if (chatAppendGeneration === chatAppendAtStart) {
                                    const safeMessage = formatScriptLabel(message, "");
                                    const collapsedText = `${safeMessage} (×${nextCount})`;
                                    last.textContent = collapsedText;
                                    return last;
                                }
                            }
                        }
                    }
                }
            }
        }
    } catch (error) {
        if (!isStillOwned()) return null;
        errorScriptQuietly("Failed to collapse repeated system message:", error);
    }
    if (!isStillOwned()) return null;
    const line = addMessageToChat(message, "system");
    if (!line || !isStillOwned()) return line;
    try {
        const dataset = line.dataset;
        if (!isStillOwned()) return line;
        if (dataset) dataset.message = message;
    } catch (error) {
        if (!isStillOwned()) return line;
        errorScriptQuietly("Failed to record system message metadata:", error);
    }
    return line;
}

function newErrorMessage(message) {
    return addMessageToChat(message, "error");
}

/**
 * Reads the active transcript line for `stream`, preferring the private
 * fallback when the most recent write to `ChatState.transcriptLines` failed.
 * @param {{input: HTMLElement | null, output: HTMLElement | null}} lines
 * @param {"input"|"output"} stream
 * @returns {HTMLElement | null}
 */
function readTranscriptLine(lines, stream) {
    const entry = transcriptLinesFallback[stream];
    if (entry.active) {
        return entry.value;
    }
    if (lines === fallbackTranscriptLines) {
        return null;
    }
    return /** @type {HTMLElement | null} */ (readProp(lines, stream, null));
}

/**
 * Returns `ChatState.transcriptLines` when it is a non-array object, or
 * replaces corrupted values with a fresh `{ input: null, output: null }`.
 * Falls back to a private sentinel when `ChatState.transcriptLines` cannot be written.
 * @param {() => boolean} [isStillOwned]
 * @returns {{input: HTMLElement | null, output: HTMLElement | null}}
 */
function ensureTranscriptLines(isStillOwned) {
    if (isStillOwned && !isStillOwned()) return fallbackTranscriptLines;
    const existing = readProp(ChatState, "transcriptLines");
    if (isStillOwned && !isStillOwned()) return fallbackTranscriptLines;
    if (isNonArrayObject(existing)) {
        return /** @type {{input: HTMLElement | null, output: HTMLElement | null}} */ (existing);
    }
    const inputStreamGen = transcriptStreamGeneration.input;
    const outputStreamGen = transcriptStreamGeneration.output;
    const inputWriteGen = transcriptLineWriteGenerations.input;
    const outputWriteGen = transcriptLineWriteGenerations.output;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    /** @type {{input: HTMLElement | null, output: HTMLElement | null}} */
    const fresh = {
        input: transcriptLinesFallback.input.active ? transcriptLinesFallback.input.value : null,
        output: transcriptLinesFallback.output.active ? transcriptLinesFallback.output.value : null,
    };
    try {
        setTranscriptLinesObject(fresh);
        if (isStillOwned && !isStillOwned()) return fresh;
        if (
            endSessionCount === sessionAtStart &&
            connectAttempt === connectAtStart &&
            resumeAttempt === resumeAtStart
        ) {
            if (
                transcriptStreamGeneration.input === inputStreamGen &&
                transcriptLineWriteGenerations.input === inputWriteGen
            ) {
                clearTranscriptLinesFallback("input");
            }
            if (
                transcriptStreamGeneration.output === outputStreamGen &&
                transcriptLineWriteGenerations.output === outputWriteGen
            ) {
                clearTranscriptLinesFallback("output");
            }
        }
        return fresh;
    } catch {
        // Keep using private fallback tracking when ChatState.transcriptLines is unwritable.
        return fallbackTranscriptLines;
    }
}

/**
 * Updates one transcript stream slot, replacing `ChatState.transcriptLines`
 * with a fresh object if the current object is frozen, revoked, or rejects writes,
 * and storing the slot in `transcriptLinesFallback` if `ChatState` itself rejects writes.
 * @param {{input: HTMLElement | null, output: HTMLElement | null}} lines
 * @param {"input"|"output"} stream
 * @param {HTMLElement | null} line
 */
function setTranscriptLine(lines, stream, line) {
    "use strict";
    if (stream !== "input" && stream !== "output") return;
    const streamGen = transcriptStreamGeneration[stream];
    const writeGen = ++transcriptLineWriteGenerations[stream];
    const otherStream = stream === "input" ? "output" : "input";
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        transcriptStreamGeneration[stream] === streamGen &&
        transcriptLineWriteGenerations[stream] === writeGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    if (lines !== fallbackTranscriptLines) {
        try {
            lines[stream] = line;
            if (!isStillOwned()) return;
            clearTranscriptLinesFallback(stream);
            return;
        } catch {
            // Fall back to replacing frozen/read-only/revoked transcriptLines below.
        }
        if (!isStillOwned()) return;
        const otherStreamGen = transcriptStreamGeneration[otherStream];
        const otherWriteGen = transcriptLineWriteGenerations[otherStream];
        const otherLine = readTranscriptLine(lines, otherStream);
        if (!isStillOwned()) return;
        /** @type {{input: HTMLElement | null, output: HTMLElement | null}} */
        const fresh = { input: null, output: null };
        fresh[otherStream] = otherLine;
        fresh[stream] = line;
        try {
            ChatState.transcriptLines = fresh;
            if (!isStillOwned()) return;
            clearTranscriptLinesFallback(stream);
            if (
                transcriptStreamGeneration[otherStream] === otherStreamGen &&
                transcriptLineWriteGenerations[otherStream] === otherWriteGen
            ) {
                clearTranscriptLinesFallback(otherStream);
            }
            return;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to update transcript line state:", error);
        }
        if (!isStillOwned()) return;
    }
    transcriptLinesFallback[stream].active = true;
    transcriptLinesFallback[stream].value = line;
}

/**
 * Streams transcript text into one chat line per utterance.
 * @param {"input"|"output"} stream
 * @param {string} text
 * @param {{fixSpacing?: boolean}} [options] - fixSpacing: add the space that
 *     transcript fragments sometimes omit after a sentence.
 */
function appendTranscript(stream, text, options = {}) {
    if ((stream !== "input" && stream !== "output") || typeof text !== "string" || !text) return;
    const streamGen = ++transcriptStreamGeneration[stream];
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        transcriptStreamGeneration[stream] === streamGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const textChat = AppUI.getElement("text-chat");
    if (!textChat || !isStillOwned()) return;
    let fixSpacing = true;
    if (options) {
        try {
            fixSpacing = options.fixSpacing !== false;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to read transcript options:", error);
        }
        if (!isStillOwned()) return;
    }
    const lines = ensureTranscriptLines(isStillOwned);
    if (!isStillOwned()) return;
    let line = readTranscriptLine(lines, stream);
    if (!isStillOwned()) return;
    let connected = false;
    if (line) {
        try {
            connected = Boolean(line.isConnected);
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to check transcript line connection:", error);
        }
        if (!isStillOwned()) return;
    }
    if (!line || !connected) {
        line = addMessageToChat(TRANSCRIPT_LABELS[stream], stream === "input" ? "user" : "model");
        if (!isStillOwned()) return;
        setTranscriptLine(lines, stream, line);
        if (!isStillOwned()) return;
    }
    if (!line) return;
    const atBottom = isScrolledToBottom(textChat, isStillOwned);
    if (!isStillOwned()) return;
    try {
        const rawExisting = line.textContent;
        if (!isStillOwned()) return;
        const existingText = typeof rawExisting === "string" ? rawExisting : "";
        // Fragments don't always carry the space after a sentence ("dog.She").
        if (fixSpacing && /[.!?]$/.test(existingText) && /^\p{L}/u.test(text)) {
            text = " " + text;
        }
        line.textContent = existingText + text;
    } catch (error) {
        if (isStillOwned()) {
            errorScriptQuietly("Failed to update transcript line:", error);
        }
        return;
    }
    if (!isStillOwned()) return;
    if (atBottom) {
        scrollToBottom(textChat, isStillOwned);
    }
}

/** Ends the current utterance, so the next transcript text starts a new line. */
function closeTranscriptLine(stream) {
    if (stream !== "input" && stream !== "output") return;
    const streamGen = ++transcriptStreamGeneration[stream];
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        transcriptStreamGeneration[stream] === streamGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const lines = ensureTranscriptLines(isStillOwned);
    if (!isStillOwned()) return;
    setTranscriptLine(lines, stream, null);
}

/**
 * Explains why input wasn't sent: the session only takes it once the server
 * has confirmed the setup, which a resume or a WebRTC connect waits for.
 * @param {string} action - What the user tried, e.g. "speaking".
 */
function notReadyMessage(action) {
    const safeAction = formatScriptLabel(action, "that");
    return AppUI.isHidden("disconnected")
        ? `The session is still connecting. Try ${safeAction} again once it's connected.`
        : `Connect before ${safeAction}.`;
}

let userMessageGeneration = 0;

function newUserMessage() {
    const msgGen = ++userMessageGeneration;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isSameSession = () =>
        userMessageGeneration === msgGen &&
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart;
    const modalOpenAtStart = modalOpenAttemptCount;
    const dialogGenAtStart = showModalGeneration;
    const textMessage = AppUI.getControl("text-message");
    if (!textMessage || !isSameSession()) return;

    let rawValue;
    try {
        rawValue = textMessage.value;
    } catch (error) {
        if (isSameSession()) {
            errorScriptQuietly("Failed to read message input:", error);
        }
        return;
    }
    if (!isSameSession()) return;
    const val = typeof rawValue === "string" ? rawValue : "";
    if (val.trim() === "") return;

    const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (!isSameSession()) return;
    let sent = false;
    if (api) {
        try {
            const sendTextMessage = api.sendTextMessage;
            if (!isSameSession()) return;
            if (typeof sendTextMessage === "function") {
                sent = !!sendTextMessage.call(api, val);
            }
        } catch (error) {
            if (isSameSession()) {
                errorScriptQuietly("Failed to send text message:", error);
                if (
                    !isSameSession() ||
                    modalOpenAttemptCount !== modalOpenAtStart ||
                    showModalGeneration !== dialogGenAtStart
                ) {
                    return;
                }
                const reason = errorReason(error);
                if (
                    isSameSession() &&
                    modalOpenAttemptCount === modalOpenAtStart &&
                    showModalGeneration === dialogGenAtStart
                ) {
                    AppUI.showModal(`Could not send message: ${reason}`);
                }
            }
            return; // The text stays in the box to send later.
        }
    }
    if (!isSameSession()) return;
    if (!sent) {
        if (
            modalOpenAttemptCount !== modalOpenAtStart ||
            showModalGeneration !== dialogGenAtStart
        ) {
            return;
        }
        const message = notReadyMessage("sending a message");
        if (
            !isSameSession() ||
            modalOpenAttemptCount !== modalOpenAtStart ||
            showModalGeneration !== dialogGenAtStart
        ) {
            return;
        }
        AppUI.showModal(message);
        return; // The text stays in the box to send later.
    }
    closeTranscriptLine("input");
    if (!isSameSession()) return;
    closeTranscriptLine("output");
    if (!isSameSession()) return;
    runCleanupStep("add user message to chat", () => addMessageToChat("You: " + val, "user"), isSameSession);
    if (!isSameSession()) return;
    markUserTurnEnd("text", { force: true });
    if (!isSameSession()) return;

    try {
        textMessage.value = "";
    } catch (error) {
        if (isSameSession()) {
            errorScriptQuietly("Failed to clear message input:", error);
        }
    }
}

// --- Audio Input Operations ---
/**
 * @param {unknown} [api]
 * @returns {G3RtcWebRtcManager | null}
 */
function webRtcManagerIfActive(api) {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isSameConnection = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    const currentApi = arguments.length > 0 ? api : readProp(AppState, "geminiLiveApi");
    if (!isSameConnection()) return null;
    if (!isWebRtcTransport(currentApi) || !isSameConnection()) return null;
    try {
        const webRtcManager = /** @type {G3RtcWebRtcManager | null} */ (
            /** @type {Record<string, unknown>} */ (currentApi).webRtcManager || null
        );
        return isSameConnection() ? webRtcManager : null;
    } catch (error) {
        if (isSameConnection()) {
            errorScriptQuietly("Failed to read WebRTC manager:", error);
        }
        return null;
    }
}

function isMicOn() {
    return !AppUI.isHidden("micBtn");
}

function isCameraOn() {
    return !AppUI.isHidden("cameraBtn");
}

let micStateGeneration = 0;
let cameraStateGeneration = 0;

function showMicState(on) {
    const isOn = Boolean(on);
    const micStateGen = ++micStateGeneration;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        micStateGeneration === micStateGen &&
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart;
    const micBtn = AppUI.getElement("micBtn");
    if (!isStillOwned()) return;
    if (micBtn) {
        try {
            micBtn.hidden = !isOn;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to update hidden state for #micBtn:", error);
        }
        if (!isStillOwned()) return;
    }
    const micOffBtn = AppUI.getElement("micOffBtn");
    if (!isStillOwned()) return;
    if (micOffBtn) {
        try {
            micOffBtn.hidden = isOn;
        } catch (error) {
            if (isStillOwned()) {
                errorScriptQuietly("Failed to update hidden state for #micOffBtn:", error);
            }
        }
    }
}

function showCameraState(on) {
    const isOn = Boolean(on);
    const cameraStateGen = ++cameraStateGeneration;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        cameraStateGeneration === cameraStateGen &&
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart;
    const cameraBtn = AppUI.getElement("cameraBtn");
    if (!isStillOwned()) return;
    if (cameraBtn) {
        try {
            cameraBtn.hidden = !isOn;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly("Failed to update hidden state for #cameraBtn:", error);
        }
        if (!isStillOwned()) return;
    }
    const cameraOffBtn = AppUI.getElement("cameraOffBtn");
    if (!isStillOwned()) return;
    if (cameraOffBtn) {
        try {
            cameraOffBtn.hidden = isOn;
        } catch (error) {
            if (isStillOwned()) {
                errorScriptQuietly("Failed to update hidden state for #cameraOffBtn:", error);
            }
        }
    }
}

/**
 * Why a getUserMedia/getDisplayMedia call failed, for an error dialog. Chrome's
 * OverconstrainedError has an empty message; the only exact constraint the app
 * sets is the picked deviceId, so it means that device is gone (e.g. unplugged).
 * On an insecure page navigator.mediaDevices is missing, so the error is a
 * TypeError that says nothing useful.
 */
function deviceErrorReason(err) {
    if (isInsecureContext()) return INSECURE_PAGE_REASON;
    if (errorName(err) === "OverconstrainedError") return "the selected device isn't available";
    return errorReason(err);
}

async function startAudioInput() {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const initialMicCount = AppStateAttemptCounts.micAttempt;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isStale = () =>
        endSessionCount !== sessionAtStart ||
        isAttemptStale("micAttempt", attempt, attemptCount) ||
        endSessionCount !== sessionAtStart;
    const isSuperseded = () =>
        endSessionCount !== sessionAtStart ||
        (hasAttempt
            ? isAttemptSuperseded("micAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.micAttempt !== initialMicCount + 1) ||
        endSessionCount !== sessionAtStart;
    const isOwned = () => !isSuperseded();
    const isSameConnectionStreamOwned = () =>
        resumeAttempt === resumeAtStart && isOwned() && resumeAttempt === resumeAtStart;
    const stopOwnedMic = () => {
        const resumeAtStop = resumeAttempt;
        const expectedMicCount = AppStateAttemptCounts.micAttempt + 1;
        stopAudioInput();
        const micBump = AppStateAttemptLastBumped.micAttempt;
        if (!micBump || micBump.count !== expectedMicCount || resumeAttempt !== resumeAtStop) {
            return () => false;
        }
        const postAttempt = micBump.attempt;
        return () => {
            if (
                endSessionCount !== sessionAtStart ||
                resumeAttempt !== resumeAtStop ||
                AppStateAttemptCounts.micAttempt !== expectedMicCount
            ) {
                return false;
            }
            if (postAttempt !== undefined) {
                if (hasAttempt && postAttempt !== nextAttemptValue(attempt, expectedMicCount)) return false;
                return (
                    !isAttemptSuperseded("micAttempt", postAttempt, expectedMicCount) &&
                    endSessionCount === sessionAtStart &&
                    resumeAttempt === resumeAtStop
                );
            }
            return true;
        };
    };
    try {
        ({ attempt, count: attemptCount } = nextAttempt("micAttempt"));
        hasAttempt = true;
        if (isStale()) return false;
        if (!isMicOn()) {
            if (!isStale()) {
                const isPostStopOwned = stopOwnedMic();
                if (isPostStopOwned()) {
                    runCleanupStep("showMicState", () => showMicState(false), isPostStopOwned);
                }
            }
            return false;
        }
        if (isStale()) return false;
        const deviceId = AppUI.getValue("audioSource") || null;
        if (isStale()) return false;
        const initialApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
        if (isStale()) return false;
        const resumeAtRtc = resumeAttempt;
        const isSameRtcNotStale = () =>
            resumeAttempt === resumeAtRtc && !isStale() && resumeAttempt === resumeAtRtc;
        const webRtcManager = webRtcManagerIfActive(initialApi);
        if (!isSameRtcNotStale()) return false;
        /** @type {LiveAudioInputManager | null} */
        let audioInput = null;
        if (webRtcManager) {
            /** @type {unknown} */
            let startMicrophone;
            try {
                startMicrophone = webRtcManager.startMicrophone;
            } catch (err) {
                if (resumeAttempt !== resumeAtRtc) return false;
                throw err;
            }
            if (!isSameRtcNotStale()) return false;
            if (typeof startMicrophone !== "function") {
                throw new Error("Microphone input is not available");
            }
            const startMicPromise = /** @type {unknown} */ (startMicrophone.call(webRtcManager, deviceId));
            const startMicResult = await awaitOwnedValue(startMicPromise, () => !isStale(), {
                fallbackNativePromise: true,
            });
            if (startMicResult.superseded) return false;
        } else {
            const currentAudioInput = AppState.liveAudioInputManager;
            if (isStale()) return false;
            audioInput = currentAudioInput;
            const updateAudioInterval = currentAudioInput?.updateAudioInterval;
            if (isStale()) return false;
            if (!currentAudioInput || typeof updateAudioInterval !== "function") {
                throw new Error("Microphone input is not available");
            }
            // Switching mics: keep the open WebSocket stream marked active
            // across disconnectMicrophone() and send what the old mic captured.
            const preProcessor = readProp(currentAudioInput, "processor");
            if (isStale()) return false;
            if (resumeAttempt === resumeAtStart) {
                if (preProcessor && readProp(initialApi, "isSetupComplete")) {
                    if (isStale()) return false;
                    if (resumeAttempt === resumeAtStart) {
                        writeAppStateWithFallback(
                            "wsAudioStreamActive",
                            true,
                            "set wsAudioStreamActive",
                            isSameConnectionStreamOwned
                        );
                    }
                }
                if (isStale()) return false;
                if (resumeAttempt === resumeAtStart) {
                    runCleanupStep(
                        "startAudioInput recordChunk",
                        () => {
                            const recordChunk = currentAudioInput.recordChunk;
                            if (!isStale() && resumeAttempt === resumeAtStart && typeof recordChunk === "function") {
                                recordChunk.call(currentAudioInput);
                            }
                        },
                        isSameConnectionStreamOwned
                    );
                }
                if (isStale()) return false;
            }
            currentAudioInput.deviceId = deviceId;
            if (isStale()) return false;
            const audioInterval = AppUI.getValue("audioInterval");
            if (isStale()) return false;
            const updateIntervalPromise = /** @type {unknown} */ (
                updateAudioInterval.call(currentAudioInput, audioInterval)
            );
            const updateIntervalResult = await awaitOwnedValue(updateIntervalPromise, () => !isStale(), {
                fallbackNativePromise: true,
            });
            if (updateIntervalResult.superseded) return false;
        }
        if (isStale()) return false;
        if (!isMicOn()) {
            if (!isStale()) {
                const isPostStopOwned = stopOwnedMic();
                if (isPostStopOwned()) {
                    runCleanupStep("showMicState", () => showMicState(false), isPostStopOwned);
                }
            }
            return false;
        }
        if (isStale()) return false;
        if (!webRtcManager && resumeAttempt === resumeAtStart) {
            const postProcessor = readProp(audioInput, "processor");
            if (isStale()) return false;
            if (postProcessor && resumeAttempt === resumeAtStart) {
                const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (
                    readProp(AppState, "geminiLiveApi")
                );
                if (isStale()) return false;
                if (resumeAttempt === resumeAtStart && readProp(currentApi, "isSetupComplete")) {
                    if (isStale()) return false;
                    if (resumeAttempt === resumeAtStart) {
                        writeAppStateWithFallback(
                            "wsAudioStreamActive",
                            true,
                            "set wsAudioStreamActive",
                            isSameConnectionStreamOwned
                        );
                    }
                }
            }
            if (isStale()) return false;
        }
        const stream = webRtcManager ? readProp(webRtcManager, "micStream") : readProp(audioInput, "stream");
        if (isStale()) return false;
        startMicLevelMeter(stream);
        if (isStale()) return false;
        // Device names are only visible once the user has granted access.
        refreshDeviceListsSafely();
        return !isSuperseded();
    } catch (err) {
        if (isSuperseded()) return false;
        const modalOpenBeforeCatch = modalOpenAttemptCount;
        const dialogGenBeforeCatch = showModalGeneration;
        errorScriptQuietly("Failed to start microphone:", err);
        if (isSuperseded()) return false;
        // E.g. switching to another mic mid-turn: like turning the mic off,
        // this ends the turn, or it stays open with nothing being sent.
        runCleanupStep("endUserTurn", () => endUserTurn(), isOwned);
        if (isSuperseded()) return false;
        const isPostStopOwned = stopOwnedMic();
        if (!isPostStopOwned()) return false;
        runCleanupStep("showMicState", () => showMicState(false), isPostStopOwned);
        if (
            !isPostStopOwned() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return false;
        }
        const reason = deviceErrorReason(err);
        if (
            !isPostStopOwned() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return false;
        }
        AppUI.showModal(`Could not start the microphone: ${reason}`);
        return false;
    }
}

/** The level meter is decorative: if the browser refuses it, the mic stays on without it. */
function startMicLevelMeter(stream) {
    // A start superseded while its permission prompt was open returns without
    // a stream; the newer start shows the meter once it has one.
    if (!stream) return;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const micAttemptCount = AppStateAttemptCounts.micAttempt;
    const initialMicAttempt = readProp(AppState, "micAttempt");
    const hasFiniteInitialMicAttempt = typeof initialMicAttempt === "number" && Number.isFinite(initialMicAttempt);
    const isCounterStale = () =>
        endSessionCount !== sessionAtStart ||
        resumeAttempt !== resumeAtStart ||
        AppStateAttemptCounts.micAttempt !== micAttemptCount;
    const isStale = () => {
        if (isCounterStale()) return true;
        if (hasFiniteInitialMicAttempt && readProp(AppState, "micAttempt") !== initialMicAttempt) {
            return true;
        }
        return isCounterStale();
    };
    const isOwned = () => !isStale();
    try {
        if (isStale()) return;
        const meter = AppState.micLevelMeter;
        if (isStale()) return;
        const start = meter?.start;
        if (isStale()) return;
        if (!meter || typeof start !== "function") {
            throw new Error("Microphone level meter is not available");
        }
        start.call(meter, stream);
    } catch (err) {
        if (isStale()) return;
        errorScriptQuietly("Could not start the microphone level meter:", err);
        setOwnedHidden(AppUI, "micLevel", true, isOwned);
        return;
    }
    if (isStale()) return;
    setOwnedHidden(AppUI, "micLevel", false, isOwned);
}

/**
 * Evaluates an optional ownership predicate for error logging. Returns `true`
 * when no predicate is provided or when it throws, so best-effort helpers
 * never let a predicate error escape.
 * @param {(() => boolean) | null | undefined} isStillOwned
 * @returns {boolean}
 */
function isScriptLogOwned(isStillOwned) {
    if (typeof isStillOwned !== "function") return true;
    try {
        return Boolean(isStillOwned());
    } catch {
        return true;
    }
}

/**
 * Runs a teardown step in isolation so one failing step cannot prevent later
 * media, timer, or UI cleanup steps from completing. When `isStillOwned` is
 * provided and returns false after `step` throws, suppresses the stale error
 * log without re-reading ownership on the non-throwing path.
 * @param {string} label - Short step name for error logs.
 * @param {() => void} step
 * @param {(() => boolean) | null | undefined} [isStillOwned]
 */
function runCleanupStep(label, step, isStillOwned) {
    try {
        step();
    } catch (error) {
        if (!isScriptLogOwned(isStillOwned)) return;
        errorScriptQuietly(`Cleanup step failed (${formatScriptLabel(label)}):`, error);
    }
}

/**
 * Assigns a property on `AppState` in strict mode so a frozen `AppState` or
 * non-writable property throws instead of silently dropping the update.
 * @template {keyof typeof AppState} K
 * @param {K} key
 * @param {(typeof AppState)[K]} value
 */
function setAppState(key, value) {
    "use strict";
    const hasFallback = Object.prototype.hasOwnProperty.call(AppStateFallback, key);
    const fallbackKey = /** @type {keyof typeof AppStateFallback} */ (key);
    const writeGen = hasFallback ? ++AppStateWriteGenerations[fallbackKey] : 0;
    AppState[key] = value;
    if (hasFallback && AppStateWriteGenerations[fallbackKey] === writeGen) {
        AppStateFallback[fallbackKey].active = false;
    }
}

/**
 * Writes a tracked `AppState` field in strict mode, storing the value in
 * `AppStateFallback` if `AppState` is frozen, non-writable, or throws on write.
 * On failure, suppresses stale fallback/error logs when a newer write to `key`
 * ran re-entrantly or `isStillOwned` reports supersession.
 * @template {keyof typeof AppStateFallback} K
 * @param {K} key
 * @param {(typeof AppState)[K]} value
 * @param {string} label - Short step name for error logs.
 * @param {(() => boolean) | undefined} [isStillOwned]
 * @returns {boolean} True when the write succeeded on `AppState`.
 */
function writeAppStateWithFallback(key, value, label, isStillOwned) {
    const expectedGen = AppStateWriteGenerations[key] + 1;
    const isWriteOwned = () =>
        AppStateWriteGenerations[key] === expectedGen &&
        (!isStillOwned || (Boolean(isStillOwned()) && AppStateWriteGenerations[key] === expectedGen));
    try {
        setAppState(key, value);
        return true;
    } catch (error) {
        if (!isWriteOwned()) return false;
        errorScriptQuietly(`Cleanup step failed (${formatScriptLabel(label)}):`, error);
        if (!isWriteOwned()) return false;
        const entry = /** @type {{ active: boolean, value: unknown }} */ (AppStateFallback[key]);
        entry.active = true;
        entry.value = value;
        return false;
    }
}

/**
 * Reads a tracked `AppState` field, preferring `AppStateFallback` when the most
 * recent write to `AppState[key]` failed.
 * @template {keyof typeof AppStateFallback} K
 * @param {K} key
 * @param {(typeof AppState)[K]} defaultValue
 * @returns {(typeof AppState)[K]}
 */
function readAppStateWithFallback(key, defaultValue) {
    const entry = AppStateFallback[key];
    if (entry.active) {
        return /** @type {(typeof AppState)[K]} */ (entry.value);
    }
    return /** @type {(typeof AppState)[K]} */ (readProp(AppState, key, defaultValue));
}

/**
 * Clears `AppState[key]` when `canClearOnReadError` confirms ownership and
 * `AppState[key]` still holds `expectedValue` (or cannot be read), while
 * preserving readable replacement values. Pass `canClearOnReadError` returning
 * `false` when a newer take has already claimed the slot.
 * @template {"mediaRecorder" | "cleanupRecording" | "cancelRecording"} K
 * @param {K} key
 * @param {(typeof AppState)[K]} expectedValue
 * @param {(() => boolean)=} canClearOnReadError
 * @returns {boolean} True when the field matched or was unreadable while still owned.
 */
function clearOwnedAppStateField(key, expectedValue, canClearOnReadError) {
    if (typeof canClearOnReadError === "function" && !canClearOnReadError()) {
        return false;
    }
    let shouldClear;
    try {
        shouldClear = AppState[key] === expectedValue;
    } catch {
        shouldClear = true;
    }
    if (shouldClear && typeof canClearOnReadError === "function") {
        shouldClear = Boolean(canClearOnReadError());
    }
    if (shouldClear) {
        runCleanupStep(
            `clear ${formatScriptLabel(key)}`,
            () => {
                AppState[key] = null;
            },
            typeof canClearOnReadError === "function" ? canClearOnReadError : undefined
        );
    }
    return shouldClear;
}

/**
 * Computes the next finite monotonic attempt number for `AppState[key]`,
 * recovering from deleted, non-numeric, non-finite, or precision-saturated
 * values via the private monotonic counter `count`.
 * @param {unknown} raw
 * @param {number} count
 * @returns {number}
 */
function nextAttemptValue(raw, count) {
    const base = typeof raw === "number" && Number.isFinite(raw) && raw + 1 !== raw ? raw : count - 1;
    return base + 1;
}

/**
 * Compares two attempt snapshots using SameValueZero semantics (`NaN` equals
 * `NaN`, `-0` equals `+0`) so a pre-existing `NaN` `AppState[key]` does not
 * self-supersede while any external mutation away from it is still detected.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function isSameAttemptValue(a, b) {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/**
 * Claims a new attempt by incrementing `AppState[key]` in strict mode so a
 * frozen `AppState` or read-only property throws instead of silently failing
 * and making the new attempt look superseded on the next comparison.
 * Also advances the private fallback counter in `AppStateAttemptCounts` before
 * reading/writing `AppState[key]` so re-entrant `bumpAttempt()` calls inside a
 * custom accessor are detected as supersession and never overwritten with a
 * stale outer value.
 * @param {AttemptKey} key
 * @returns {{ attempt: number, count: number }}
 */
function nextAttempt(key) {
    "use strict";
    const count = ++AppStateAttemptCounts[key];
    const raw = AppState[key];
    const next = nextAttemptValue(raw, count);
    if (AppStateAttemptCounts[key] !== count) {
        return { attempt: next, count };
    }
    AppState[key] = next;
    return { attempt: next, count };
}

/**
 * Advances the private monotonic supersession counter for `key` and makes a
 * best-effort strict increment of `AppState[key]` inside `runCleanupStep`.
 * @param {AttemptKey} key
 * @param {string} [label]
 * @param {(() => boolean) | undefined} [isStillOwned]
 * @returns {{ count: number, attempt: number | undefined }}
 */
function bumpAttempt(key, label = `bump ${formatScriptLabel(key)}`, isStillOwned) {
    const checkOwned = typeof isStillOwned === "function" ? isStillOwned : null;
    if (checkOwned && !checkOwned()) {
        return { count: AppStateAttemptCounts[key], attempt: undefined };
    }
    const count = ++AppStateAttemptCounts[key];
    /** @type {number | undefined} */
    let attempt;
    let bumpSuperseded = false;
    const isBumpOwned = () => {
        if (bumpSuperseded) return false;
        if (AppStateAttemptCounts[key] !== count) {
            bumpSuperseded = true;
            return false;
        }
        if (checkOwned && (!checkOwned() || AppStateAttemptCounts[key] !== count)) {
            bumpSuperseded = true;
            return false;
        }
        return true;
    };
    runCleanupStep(
        label,
        () => {
            "use strict";
            const raw = AppState[key];
            if (!isBumpOwned()) return;
            const next = nextAttemptValue(raw, count);
            AppState[key] = next;
            attempt = next;
        },
        isBumpOwned
    );
    const record = { count, attempt };
    if (isBumpOwned()) {
        AppStateAttemptLastBumped[key] = record;
    }
    return record;
}

/**
 * Captures the current private counter and (when readable and finite)
 * `AppState[key]` attempt value for detecting re-entrant supersession across
 * synchronous steps.
 * @param {AttemptKey} key
 * @returns {{ count: number, attempt: number | undefined }}
 */
function snapshotAttempt(key) {
    const count = AppStateAttemptCounts[key];
    const value = readProp(AppState, key);
    return { count, attempt: typeof value === "number" && Number.isFinite(value) ? value : undefined };
}

/**
 * Returns `true` when a `bumpAttempt()` or `snapshotAttempt()` record has been
 * superseded by a later attempt bump or direct mutation of `AppState[key]`.
 * @param {AttemptKey} key
 * @param {{ count: number, attempt: number | undefined }} record
 * @returns {boolean}
 */
function isAttemptRecordSuperseded(key, record) {
    return record.attempt !== undefined
        ? isAttemptSuperseded(key, record.attempt, record.count)
        : AppStateAttemptCounts[key] !== record.count;
}

/**
 * Returns `true` when `key` has been superseded via `AppStateAttemptCounts`
 * (e.g. a `bumpAttempt()` while `AppState` is frozen) or via `AppState[key]`.
 * Lets throwing `AppState[key]` getters propagate so `try` blocks roll back and
 * report errors cleanly.
 * @param {AttemptKey} key
 * @param {number} attempt
 * @param {number} [attemptCount]
 * @returns {boolean}
 */
function isAttemptStale(key, attempt, attemptCount) {
    if (attemptCount !== undefined && AppStateAttemptCounts[key] !== attemptCount) {
        return true;
    }
    const current = AppState[key];
    if (attemptCount !== undefined && AppStateAttemptCounts[key] !== attemptCount) {
        return true;
    }
    return current !== attempt;
}

/**
 * Returns `true` when `key` has been superseded via `AppStateAttemptCounts`
 * or when `AppState[key]` is readable and differs from `attempt`.
 * Treats an unreadable getter (with no fallback supersession) as still
 * current (`false`) so cleanup and error reporting still run instead of
 * throwing or leaving live streams unstopped.
 * @param {AttemptKey} key
 * @param {number} attempt
 * @param {number} [attemptCount]
 * @returns {boolean}
 */
function isAttemptSuperseded(key, attempt, attemptCount) {
    if (attemptCount !== undefined && AppStateAttemptCounts[key] !== attemptCount) {
        return true;
    }
    try {
        const current = AppState[key];
        if (attemptCount !== undefined && AppStateAttemptCounts[key] !== attemptCount) {
            return true;
        }
        return current !== attempt;
    } catch (error) {
        const superseded = attemptCount !== undefined && AppStateAttemptCounts[key] !== attemptCount;
        if (!superseded) {
            errorScriptQuietly(`Failed to read AppState.${formatScriptLabel(key)}:`, error);
        }
        return superseded || (attemptCount !== undefined && AppStateAttemptCounts[key] !== attemptCount);
    }
}

/**
 * Checks a plain data-property `AppState[key]` without invoking custom getters,
 * detecting direct external mutations (`AppState[key] = ...`), `delete AppState[key]`
 * (when `hadOwnData` is true), and setter-only redefinitions while preserving
 * single-read semantics for one-shot getter stubs.
 * @param {AttemptKey} key
 * @param {number} attempt
 * @param {boolean} [hadOwnData]
 * @returns {boolean}
 */
function isAttemptDataValueSuperseded(key, attempt, hadOwnData = true) {
    try {
        const desc = Object.getOwnPropertyDescriptor(AppState, key);
        if (desc) {
            if ("value" in desc) {
                return desc.value !== attempt;
            }
            if (typeof desc.get !== "function") {
                return attempt !== undefined;
            }
            return false;
        }
        return hadOwnData && attempt !== undefined;
    } catch {
        return false;
    }
}

let audioStreamEndCount = 0;

// With automatic activity detection the server ends a spoken turn after a
// stretch of quiet audio, so when WebSocket media stops mid-sentence it keeps
// waiting and the last words get no answer. audio_stream_end tells it the audio
// stopped; the buffered audio goes first. Over WebRTC the server sees the
// track stop, and with detection off endUserTurn()'s activity_end does this.
/** @param {GeminiLiveAPI | null | undefined} [api] */
function endAudioStream(api) {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const micRecord = snapshotAttempt("micAttempt");
    const hasScalarOwnership = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    const isStillOwned = () =>
        hasScalarOwnership() && !isAttemptRecordSuperseded("micAttempt", micRecord) && hasScalarOwnership();
    if (!isStillOwned()) return;
    const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (
        arguments.length > 0 ? api : readProp(AppState, "geminiLiveApi")
    );
    if (!isStillOwned() || !currentApi) return;
    if (!readProp(currentApi, "isSetupComplete") || !isStillOwned()) return;
    if (readProp(currentApi, "disableDetection") || !isStillOwned()) return;
    if (isWebRtcTransport(currentApi) || !isStillOwned()) return;
    if (!isMicOn() || !isStillOwned()) return;
    const audioInput = /** @type {LiveAudioInputManager | null | undefined} */ (
        readProp(AppState, "liveAudioInputManager")
    );
    if (!isStillOwned()) return;
    const streamActive = readAppStateWithFallback("wsAudioStreamActive", false);
    if (!isStillOwned()) return;
    if (!streamActive) {
        const processor = readProp(audioInput, "processor");
        if (!isStillOwned() || !processor) return;
    }
    runCleanupStep(
        "endAudioStream recordChunk",
        () => {
            const recordChunk = audioInput?.recordChunk;
            if (isStillOwned() && typeof recordChunk === "function") {
                recordChunk.call(audioInput);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "endAudioStream sendAudioStreamEnd",
        () => {
            const sendAudioStreamEnd = currentApi.sendAudioStreamEnd;
            if (isStillOwned() && typeof sendAudioStreamEnd === "function") {
                sendAudioStreamEnd.call(currentApi);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    audioStreamEndCount++;
    writeAppStateWithFallback("wsAudioStreamActive", false, "endAudioStream clear wsAudioStreamActive", isStillOwned);
}

/** @param {GeminiLiveAPI | null | undefined} [api] */
function stopAudioInput(api) {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isSameConnection = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    const initialMicRecord = arguments.length > 0 ? null : snapshotAttempt("micAttempt");
    const isInitialOwned = () =>
        isSameConnection() &&
        (!initialMicRecord || !isAttemptRecordSuperseded("micAttempt", initialMicRecord)) &&
        isSameConnection();
    if (!isInitialOwned()) return;
    const currentApi = /** @type {GeminiLiveAPI | null | undefined} */ (
        arguments.length > 0 ? api : readProp(AppState, "geminiLiveApi")
    );
    if (!isInitialOwned()) return;
    const micBump = bumpAttempt("micAttempt", "increment micAttempt", isSameConnection);
    const isStillOwned = () =>
        isSameConnection() && !isAttemptRecordSuperseded("micAttempt", micBump) && isSameConnection();
    if (!isStillOwned()) return;
    // A "Start speaking" waiting on this mic no longer owns a turn.
    runCleanupStep("cancelTurnStart", () => cancelTurnStart(), isStillOwned);
    if (!isStillOwned()) return;
    runCleanupStep("endAudioStream", () => endAudioStream(currentApi), isStillOwned);
    if (!isStillOwned()) return;
    writeAppStateWithFallback("wsAudioStreamActive", false, "clear wsAudioStreamActive", isStillOwned);
    if (!isStillOwned()) return;
    runCleanupStep(
        "micLevelMeter.stop",
        () => {
            const meter = AppState.micLevelMeter;
            if (!isStillOwned() || !meter) return;
            const stop = meter.stop;
            if (isStillOwned() && typeof stop === "function") {
                stop.call(meter);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep("hide micLevel", () => setOwnedHidden(AppUI, "micLevel", true, isStillOwned), isStillOwned);
    if (!isStillOwned()) return;
    // Over WebRTC a stopped track sends nothing, so ACTIVITY_END may never come.
    runCleanupStep("hide hearing", () => showHearingUser(false), isStillOwned);
    if (!isStillOwned()) return;
    runCleanupStep(
        "webRtcManager.stopMicrophone",
        () => {
            const webRtcManager = currentApi?.webRtcManager;
            if (!isStillOwned() || !webRtcManager) return;
            const stopMicrophone = webRtcManager.stopMicrophone;
            if (isStillOwned() && typeof stopMicrophone === "function") {
                stopMicrophone.call(webRtcManager);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "liveAudioInputManager.disconnectMicrophone",
        () => {
            const audioInput = AppState.liveAudioInputManager;
            if (!isStillOwned() || !audioInput) return;
            const disconnectMicrophone = audioInput.disconnectMicrophone;
            if (isStillOwned() && typeof disconnectMicrophone === "function") {
                disconnectMicrophone.call(audioInput);
            }
        },
        isStillOwned
    );
}

function micBtnClick() {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isSameConnection = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    const micRecord = snapshotAttempt("micAttempt");
    const isInitialOwned = () =>
        isSameConnection() && !isAttemptRecordSuperseded("micAttempt", micRecord) && isSameConnection();
    if (!isInitialOwned()) return;
    runCleanupStep("endUserTurn", () => endUserTurn(), isInitialOwned); // Turning the mic off mid-turn ends the turn.
    if (!isInitialOwned()) return;
    const expectedMicCount = AppStateAttemptCounts.micAttempt + 1;
    runCleanupStep(
        "stopAudioInput",
        () => stopAudioInput(),
        () => isSameConnection() && AppStateAttemptCounts.micAttempt <= expectedMicCount
    );
    const micBump = AppStateAttemptLastBumped.micAttempt;
    if (!micBump) {
        return;
    }
    const isPostStopOwned = () =>
        isSameConnection() &&
        micBump.count === expectedMicCount &&
        !isAttemptRecordSuperseded("micAttempt", micBump) &&
        isSameConnection();
    if (!isPostStopOwned()) {
        return;
    }
    runCleanupStep("showMicState", () => showMicState(false), isPostStopOwned);
}

function micOffBtnClick() {
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const micRecord = snapshotAttempt("micAttempt");
    const micStateGenBefore = micStateGeneration;
    const hasSessionOwnership = () =>
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    if (
        !hasSessionOwnership() ||
        isAttemptRecordSuperseded("micAttempt", micRecord) ||
        !hasSessionOwnership()
    ) {
        return;
    }
    showMicState(true);
    if (
        !hasSessionOwnership() ||
        micStateGeneration !== micStateGenBefore + 1 ||
        isAttemptRecordSuperseded("micAttempt", micRecord) ||
        !hasSessionOwnership() ||
        micStateGeneration !== micStateGenBefore + 1
    ) {
        return;
    }
    startAudioInput();
}

const MIC_ENDED_MESSAGE =
    "The microphone stopped: it was unplugged or the browser's access to it was turned off. " +
    "Turn the mic back on to keep talking.";
const MIC_FAILED_MESSAGE =
    "The microphone stopped: the browser's audio processing for it failed. Turn the mic back on to keep talking.";
const CAMERA_ENDED_MESSAGE =
    "The camera stopped: it was unplugged or the browser's access to it was turned off. " +
    "Turn the camera back on to keep sharing video.";

// The microphone's track ended, or its capture worklet failed, without the app
// stopping it: turn the mic off and say why.
function microphoneEnded(message = MIC_ENDED_MESSAGE) {
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const modalOpenAtStart = modalOpenAttemptCount;
    const dialogGenAtStart = showModalGeneration;
    const micRecord = snapshotAttempt("micAttempt");
    const hasSessionOwnership = () =>
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const isInitialOwned = () =>
        hasSessionOwnership() &&
        !isAttemptRecordSuperseded("micAttempt", micRecord) &&
        hasSessionOwnership();
    if (!isInitialOwned()) return;
    if (!isMicOn() || !isInitialOwned()) return;
    const expectedMicCount = AppStateAttemptCounts.micAttempt + 1;
    micBtnClick();
    const micBump = AppStateAttemptLastBumped.micAttempt;
    if (
        !hasSessionOwnership() ||
        !micBump ||
        micBump.count !== expectedMicCount ||
        isAttemptRecordSuperseded("micAttempt", micBump) ||
        !hasSessionOwnership() ||
        modalOpenAttemptCount !== modalOpenAtStart ||
        showModalGeneration !== dialogGenAtStart
    ) {
        return;
    }
    AppUI.showModal(message);
}

let userTurnStateGeneration = 0;

// With automatic activity detection disabled, the server only knows where a
// spoken turn starts and ends from activity_start/activity_end messages.
function setUserTurnActive(active) {
    const isActive = Boolean(active);
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const turnGen = ++userTurnStateGeneration;
    const isStillOwned = () =>
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart &&
        userTurnStateGeneration === turnGen;
    writeAppStateWithFallback("userTurnActive", isActive, "set userTurnActive", isStillOwned);
    if (!isStillOwned()) return;
    setOwnedText(AppUI, "turnBtn", isActive ? "Done speaking" : "Start speaking", isStillOwned);
}

let turnStartCancelGeneration = 0;

function cancelTurnStart() {
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const cancelGen = ++turnStartCancelGeneration;
    const turnRecord = snapshotAttempt("turnAttempt");
    const hasScalarOwnership = () =>
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart &&
        turnStartCancelGeneration === cancelGen;
    const isStillOwned = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("turnAttempt", turnRecord) &&
        hasScalarOwnership();
    if (!isStillOwned()) return;
    writeAppStateWithFallback("turnStarting", false, "clear turnStarting", isStillOwned);
    if (!isStillOwned()) return;
    bumpAttempt("turnAttempt", "increment turnAttempt", hasScalarOwnership);
}

async function turnBtnClick() {
    if (readAppStateWithFallback("userTurnActive", false)) {
        endUserTurn();
        return;
    }
    if (readAppStateWithFallback("turnStarting", false)) return; // Already waiting for the microphone.
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const modalOpenAtStart = modalOpenAttemptCount;
    const dialogGenAtStart = showModalGeneration;
    const turnAttemptCountAtStart = AppStateAttemptCounts.turnAttempt;
    const isSameConnection = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    const isTurnPreOwned = () =>
        isSameConnection() && AppStateAttemptCounts.turnAttempt === turnAttemptCountAtStart;
    const initialApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (!isTurnPreOwned()) return;
    const isSetupComplete = initialApi ? readProp(initialApi, "isSetupComplete") : false;
    if (!isTurnPreOwned()) return;
    if (!initialApi || !isSetupComplete) {
        const isEarlyReadyOwned = () =>
            isTurnPreOwned() &&
            modalOpenAttemptCount === modalOpenAtStart &&
            showModalGeneration === dialogGenAtStart;
        if (isEarlyReadyOwned()) {
            const turnRecordBeforeNotReady = snapshotAttempt("turnAttempt");
            const isEarlyReadyStillOwned = () =>
                isEarlyReadyOwned() &&
                !isAttemptRecordSuperseded("turnAttempt", turnRecordBeforeNotReady) &&
                isEarlyReadyOwned();
            if (isEarlyReadyStillOwned()) {
                const message = notReadyMessage("speaking");
                if (isEarlyReadyStillOwned()) {
                    AppUI.showModal(message);
                }
            }
        }
        return;
    }
    const expectedAttemptCount = AppStateAttemptCounts.turnAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isCatchSuperseded = () =>
        !isSameConnection() ||
        (hasAttempt
            ? isAttemptSuperseded("turnAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.turnAttempt !== expectedAttemptCount) ||
        !isSameConnection();
    const isTurnStale = () =>
        !isSameConnection() || isAttemptStale("turnAttempt", attempt, attemptCount) || !isSameConnection();
    const isTurnCountOwned = () => isSameConnection() && AppStateAttemptCounts.turnAttempt === attemptCount;
    /** @type {GeminiLiveAPI | null | undefined} */
    let activeApi = initialApi;
    /** @type {((active: boolean) => unknown) | null} */
    let sendVoiceActivityMessage = null;
    let activityStarted = false;
    try {
        ({ attempt, count: attemptCount } = nextAttempt("turnAttempt"));
        hasAttempt = true;
        if (!isTurnCountOwned()) return;
        setAppState("turnStarting", true);
        if (!isTurnCountOwned()) return;
        const micOn = isMicOn();
        if (!isTurnCountOwned()) return;
        if (!micOn) {
            showMicState(true);
            if (!isTurnCountOwned()) return;
            const started = await startAudioInput();
            // The session ended, resumed, or the mic was stopped/switched during
            // the permission prompt; this click no longer owns the turn.
            if (!started || isTurnStale()) {
                return;
            }
            // The session may have started resuming during the permission prompt.
            activeApi = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
        }
        // Over WebSocket, audio is sent every audioInterval ms; send what the mic
        // captured before the click first, or it arrives inside the turn.
        runCleanupStep(
            "turnBtnClick recordChunk",
            () => {
                if (!isTurnCountOwned() || isWebRtcTransport(activeApi) || !isTurnCountOwned()) return;
                const audioInput = AppState.liveAudioInputManager;
                if (!isTurnCountOwned()) return;
                const recordChunk = audioInput?.recordChunk;
                if (audioInput && isTurnCountOwned() && typeof recordChunk === "function") {
                    recordChunk.call(audioInput);
                }
            },
            isTurnCountOwned
        );
        if (!isTurnCountOwned()) return;
        let sent = false;
        const modalOpenBeforeSend = modalOpenAttemptCount;
        const dialogGenBeforeSend = showModalGeneration;
        const sendFn = activeApi ? activeApi.sendVoiceActivityMessage : null;
        if (isTurnStale()) return;
        if (activeApi && typeof sendFn === "function") {
            sendVoiceActivityMessage = sendFn;
            sent = !!sendVoiceActivityMessage.call(activeApi, true);
        }
        if (sent) activityStarted = true;
        if (isTurnStale()) {
            if (
                activityStarted &&
                isSameConnection() &&
                !readAppStateWithFallback("userTurnActive", false) &&
                isSameConnection()
            ) {
                runCleanupStep(
                    "rollback activity_start on superseded turn start",
                    () => {
                        if (isSameConnection() && activeApi && typeof sendVoiceActivityMessage === "function") {
                            sendVoiceActivityMessage.call(activeApi, false);
                        }
                    },
                    isSameConnection
                );
                activityStarted = false;
            }
            return;
        }
        if (!sent) {
            const isSentFalseModalOwned = () =>
                isSameConnection() &&
                !isAttemptSuperseded("turnAttempt", attempt, attemptCount) &&
                isSameConnection() &&
                modalOpenAttemptCount === modalOpenBeforeSend &&
                showModalGeneration === dialogGenBeforeSend;
            if (!isSentFalseModalOwned()) return;
            const message = notReadyMessage("speaking");
            if (!isSentFalseModalOwned()) return;
            AppUI.showModal(message);
            return;
        }
        const turnStateGen = ++userTurnStateGeneration;
        setAppState("userTurnActive", true);
        activityStarted = false;
        const isTurnTextOwned = () =>
            isSameConnection() &&
            AppStateAttemptCounts.turnAttempt === attemptCount &&
            userTurnStateGeneration === turnStateGen;
        if (!isTurnTextOwned()) {
            return;
        }
        setOwnedText(AppUI, "turnBtn", "Done speaking", isTurnTextOwned);
        if (!isTurnTextOwned()) {
            return;
        }
        markUserSpeechStart(); // Also over the model; the server's echo may lag.
    } catch (err) {
        if (isCatchSuperseded()) {
            return;
        }
        const modalOpenBeforeCatch = modalOpenAttemptCount;
        const dialogGenBeforeCatch = showModalGeneration;
        if (activityStarted) {
            runCleanupStep(
                "rollback activity_start on turn start failure",
                () => {
                    if (activeApi && typeof sendVoiceActivityMessage === "function") {
                        sendVoiceActivityMessage.call(activeApi, false);
                    }
                },
                () => !isCatchSuperseded()
            );
            if (isCatchSuperseded()) return;
            setUserTurnActive(false);
        }
        if (isCatchSuperseded()) return;
        errorScriptQuietly("Failed to start speaking turn:", err);
        if (
            isCatchSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return;
        }
        const reason = errorReason(err);
        if (
            isCatchSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return;
        }
        AppUI.showModal(`Could not start speaking: ${reason}`);
    } finally {
        const isFinallyOwned = () =>
            hasAttempt &&
            isSameConnection() &&
            !isAttemptSuperseded("turnAttempt", attempt, attemptCount) &&
            isSameConnection();
        if (isFinallyOwned()) {
            writeAppStateWithFallback("turnStarting", false, "clear turnStarting", isFinallyOwned);
        }
    }
}

function endUserTurn() {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const turnGenAtStart = userTurnStateGeneration;
    if (!readAppStateWithFallback("userTurnActive", false)) return;
    if (
        endSessionCount !== sessionAtStart ||
        resumeAttempt !== resumeAtStart ||
        userTurnStateGeneration !== turnGenAtStart
    ) {
        return;
    }
    const turnGen = ++userTurnStateGeneration;
    const isStillOwned = () =>
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart &&
        userTurnStateGeneration === turnGen;
    const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (!isStillOwned()) return;
    // Over WebSocket, audio is sent every audioInterval ms; send what is
    // buffered first, or the end of the utterance arrives after activity_end.
    runCleanupStep(
        "endUserTurn recordChunk",
        () => {
            if (!isStillOwned() || isWebRtcTransport(api) || !isStillOwned()) return;
            const audioInput = AppState.liveAudioInputManager;
            if (!isStillOwned() || !audioInput) return;
            const recordChunk = audioInput.recordChunk;
            if (isStillOwned() && typeof recordChunk === "function") {
                recordChunk.call(audioInput);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "endUserTurn sendVoiceActivityMessage",
        () => {
            const sendVoiceActivityMessage = api?.sendVoiceActivityMessage;
            if (isStillOwned() && api && typeof sendVoiceActivityMessage === "function") {
                sendVoiceActivityMessage.call(api, false);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep("endUserTurn markUserTurnEnd", () => markUserTurnEnd("end of turn"), isStillOwned);
    if (!isStillOwned()) return;
    writeAppStateWithFallback("userTurnActive", false, "endUserTurn clear userTurnActive", isStillOwned);
    if (!isStillOwned()) return;
    runCleanupStep(
        "endUserTurn setUserTurnActive",
        () => setUserTurnActive(false),
        () =>
            endSessionCount === sessionAtStart &&
            resumeAttempt === resumeAtStart &&
            (userTurnStateGeneration === turnGen || userTurnStateGeneration === turnGen + 1)
    );
}

// --- Video & Screen Capturing ---
function videoIntervalMs() {
    return parseIntervalMs(AppUI.getValue("videoInterval"), VIDEO_INTERVAL_MS);
}

let showIntervalUsedCounter = 0;
/** @type {WeakMap<object, number>} */
const showIntervalUsedGenerationByField = new WeakMap();

// Replaces a typed interval with the one the app will use: clamped, or the
// default for a blank or unusable value.
/**
 * @param {{ value?: unknown } | null | undefined} field
 * @param {{ min: number, max: number, fallback: number } | null | undefined} limits
 */
function showIntervalUsed(field, limits) {
    if (!field || typeof field !== "object" || !limits || typeof limits !== "object") return;
    const gen = ++showIntervalUsedCounter;
    showIntervalUsedGenerationByField.set(field, gen);
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        showIntervalUsedGenerationByField.get(field) === gen &&
        restoreSettingsGeneration === restoreAtStart;
    try {
        const rawValue = field.value;
        if (!isStillOwned()) return;
        const normalized = String(parseIntervalMs(rawValue, limits));
        if (!isStillOwned()) return;
        field.value = normalized;
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to normalize interval field:", error);
    }
}

async function startCameraCapture() {
    const sessionAtStart = endSessionCount;
    const cameraAttempt = ++cameraCaptureAttempt;
    const expectedAttemptCount = AppStateAttemptCounts.videoAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    /** @type {LiveVideoManager | null | undefined} */
    let camera;
    let cameraRead = false;
    let cameraStarted = false;
    const isStale = () =>
        endSessionCount !== sessionAtStart ||
        cameraCaptureAttempt !== cameraAttempt ||
        isAttemptStale("videoAttempt", attempt, attemptCount) ||
        endSessionCount !== sessionAtStart ||
        cameraCaptureAttempt !== cameraAttempt;
    const isSuperseded = () =>
        endSessionCount !== sessionAtStart ||
        cameraCaptureAttempt !== cameraAttempt ||
        (hasAttempt
            ? isAttemptSuperseded("videoAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.videoAttempt !== expectedAttemptCount) ||
        endSessionCount !== sessionAtStart ||
        cameraCaptureAttempt !== cameraAttempt;
    const isOwned = () => !isSuperseded();
    const isNotStale = () => !isStale();
    const stopStaleCameraCapture = (requireSameSession = false) => {
        const canStop = () =>
            cameraAttempt === cameraCaptureAttempt && (!requireSameSession || endSessionCount === sessionAtStart);
        if (!camera || !canStop()) return;
        runCleanupStep(
            "camera.stopWebcam",
            () => {
                const stopWebcam = camera?.stopWebcam;
                if (!canStop()) return;
                if (camera && typeof stopWebcam === "function") {
                    stopWebcam.call(camera);
                }
            },
            canStop
        );
    };
    let startPromise;
    let attachPromise;
    try {
        ({ attempt, count: attemptCount } = nextAttempt("videoAttempt"));
        hasAttempt = true;
        if (isStale()) return;
        setAppState("videoOwner", "camera");
        if (isStale()) return;
        runCleanupStep(
            "liveScreenManager.stopCapture",
            () => {
                const screenManager = AppState.liveScreenManager;
                if (isStale()) return;
                const stopCapture = screenManager?.stopCapture;
                if (isStale()) return;
                if (screenManager && typeof stopCapture === "function") {
                    stopCapture.call(screenManager);
                }
            },
            isOwned
        );
        if (isStale()) return;
        cameraRead = true;
        camera = AppState.liveVideoManager;
        if (isStale()) return;
        runCleanupStep(
            "camera.stopWebcam",
            () => {
                const stopWebcam = camera?.stopWebcam;
                if (isStale()) return;
                if (camera && typeof stopWebcam === "function") {
                    stopWebcam.call(camera);
                }
            },
            isOwned
        );
        if (isStale()) return;
        const startWebcam = camera?.startWebcam;
        if (isStale()) return;
        if (!camera || typeof startWebcam !== "function") {
            throw new Error("Camera manager is not available");
        }
        const cameraSource = AppUI.getValue("cameraSource") || null;
        if (isStale()) return;
        camera.deviceId = cameraSource;
        if (isStale()) return;
        const intervalMs = videoIntervalMs();
        if (isStale()) return;
        camera.intervalMs = intervalMs;
        if (isStale()) return;
        // WebRTC sends the camera track itself; WebSocket sends JPEG frames.
        const resumeAtSendFrames = resumeAttempt;
        const sendFrames = !webRtcManagerIfActive() && resumeAttempt === resumeAtSendFrames;
        if (isStale()) return;
        startPromise = startWebcam.call(camera, { sendFrames });
        if (isStale()) {
            if (startPromise && (typeof startPromise === "object" || typeof startPromise === "function")) {
                let isNative = false;
                let suppressedNative = false;
                /** @type {(() => void) | undefined} */
                let done;
                const settled = new Promise((resolve) => {
                    done = () => resolve(undefined);
                });
                isNative = attachScriptNativePromiseHandlers(
                    startPromise,
                    (lateStarted) => {
                        if (lateStarted !== false) stopStaleCameraCapture();
                        if (done) done();
                    },
                    () => {
                        if (done) done();
                    }
                );
                if (!isNative) {
                    // Non-Promise thenable or hostile constructor: suppress any rejected native
                    // Promise and skip stale invocation.
                    suppressedNative = suppressScriptNativePromiseRejection(startPromise);
                }
                if (isNative) {
                    await settled;
                } else if (!suppressedNative && !hasPossibleScriptThenProperty(startPromise)) {
                    stopStaleCameraCapture();
                }
            } else if (startPromise !== false) {
                stopStaleCameraCapture();
            }
            return;
        }
        const startResult = await awaitOwnedValue(startPromise, isNotStale, {
            fallbackNativePromise: true,
            onSupersededValue: (lateStarted) => {
                if (lateStarted !== false) stopStaleCameraCapture();
            },
        });
        const started = startResult.value;
        if (startResult.superseded || isStale()) {
            if (!startResult.superseded && started !== false) stopStaleCameraCapture();
            return;
        }
        if (started === false) {
            writeAppStateWithFallback("videoOwner", null, "clear videoOwner", isOwned);
            if (isSuperseded()) return;
            runCleanupStep("showCameraState", () => showCameraState(false), isOwned);
            if (isSuperseded()) return;
            const resumeAtRtc = resumeAttempt;
            const isSameRtcOwned = () =>
                resumeAttempt === resumeAtRtc && isOwned() && resumeAttempt === resumeAtRtc;
            runCleanupStep(
                "webRtcManager.detachVideoStream",
                () => {
                    const webRtcManager = webRtcManagerIfActive();
                    if (!isSameRtcOwned()) return;
                    const detachVideoStream = webRtcManager?.detachVideoStream;
                    if (!isSameRtcOwned()) return;
                    if (webRtcManager && typeof detachVideoStream === "function") {
                        detachVideoStream.call(webRtcManager);
                    }
                },
                isSameRtcOwned
            );
            return;
        }
        cameraStarted = true;
        // Re-check after the prompt: media may have fallen back to WebSocket
        // while the user answered it, so don't attach to a closed manager.
        const resumeAtRtc = resumeAttempt;
        let staleDuringAttach = false;
        const isSameRtcNotStale = () => {
            if (staleDuringAttach || resumeAttempt !== resumeAtRtc) return false;
            if (!isNotStale()) {
                staleDuringAttach = true;
                return false;
            }
            return resumeAttempt === resumeAtRtc;
        };
        const webRtcManager = webRtcManagerIfActive();
        if (isStale()) {
            stopStaleCameraCapture();
            return;
        }
        if (resumeAttempt === resumeAtRtc) {
            try {
                if (webRtcManager) {
                    const stream = camera.stream;
                    if (isStale()) {
                        stopStaleCameraCapture();
                        return;
                    }
                    if (resumeAttempt === resumeAtRtc) {
                        const attachVideoStream = webRtcManager.attachVideoStream;
                        if (isStale()) {
                            stopStaleCameraCapture();
                            return;
                        }
                        if (resumeAttempt === resumeAtRtc) {
                            if (typeof attachVideoStream !== "function") {
                                throw new Error("WebRTC video attachment is not available");
                            }
                            attachPromise = attachVideoStream.call(webRtcManager, stream);
                            const attachResult = await awaitOwnedValue(attachPromise, isSameRtcNotStale, {
                                fallbackNativePromise: true,
                            });
                            if (staleDuringAttach || isStale()) {
                                stopStaleCameraCapture();
                                return;
                            }
                            if (attachResult.superseded) {
                                if (resumeAttempt === resumeAtRtc) {
                                    stopStaleCameraCapture();
                                    return;
                                }
                            } else if (resumeAttempt === resumeAtRtc) {
                                sendFramesIfWebSocket(camera);
                            }
                        }
                    }
                } else {
                    sendFramesIfWebSocket(camera, null);
                }
            } catch (attachErr) {
                let superseded = staleDuringAttach || isSuperseded();
                let resumeChanged = resumeAttempt !== resumeAtRtc;
                const observeAttachSuperseded = () => {
                    if (resumeAttempt !== resumeAtRtc) {
                        resumeChanged = true;
                    }
                    if (!superseded && isSuperseded()) {
                        superseded = true;
                    }
                };
                suppressScriptNativePromiseRejection(attachPromise, observeAttachSuperseded);
                if (superseded || isSuperseded()) {
                    stopStaleCameraCapture(true);
                    return;
                }
                if (!resumeChanged && resumeAttempt === resumeAtRtc) {
                    throw attachErr;
                }
            }
        }
        if (isStale()) {
            stopStaleCameraCapture();
            return;
        }
        refreshDeviceListsSafely();
    } catch (err) {
        let superseded = isSuperseded();
        const observeSuperseded = () => {
            if (!superseded && isSuperseded()) {
                superseded = true;
            }
        };
        suppressScriptNativePromiseRejection(startPromise, observeSuperseded);
        observeSuperseded();
        suppressScriptNativePromiseRejection(attachPromise, observeSuperseded);
        if (superseded || isSuperseded()) {
            if (cameraStarted) stopStaleCameraCapture(true);
            return;
        }
        const modalOpenBeforeCatch = modalOpenAttemptCount;
        const dialogGenBeforeCatch = showModalGeneration;
        writeAppStateWithFallback("videoOwner", null, "clear videoOwner", isOwned);
        if (isSuperseded()) {
            if (cameraStarted) stopStaleCameraCapture(true);
            return;
        }
        errorScriptQuietly("Failed to start camera:", err);
        if (isSuperseded()) {
            if (cameraStarted) stopStaleCameraCapture(true);
            return;
        }
        runCleanupStep(
            "camera.stopWebcam",
            () => {
                const activeCamera = cameraRead
                    ? camera
                    : /** @type {LiveVideoManager | null | undefined} */ (readProp(AppState, "liveVideoManager"));
                if (isSuperseded()) return;
                const stopWebcam = activeCamera?.stopWebcam;
                if (isSuperseded()) return;
                if (activeCamera && typeof stopWebcam === "function") {
                    stopWebcam.call(activeCamera);
                }
            },
            isOwned
        );
        if (isSuperseded()) return;
        runCleanupStep("showCameraState", () => showCameraState(false), isOwned);
        if (isSuperseded()) return;
        // The screen share or previous camera was stopped above; the WebRTC
        // sender still holds its ended track, and no "ended" event will come.
        const resumeAtRtc = resumeAttempt;
        const isSameRtcOwned = () =>
            resumeAttempt === resumeAtRtc && isOwned() && resumeAttempt === resumeAtRtc;
        runCleanupStep(
            "webRtcManager.detachVideoStream",
            () => {
                const webRtcManager = webRtcManagerIfActive();
                if (!isSameRtcOwned()) return;
                const detachVideoStream = webRtcManager?.detachVideoStream;
                if (!isSameRtcOwned()) return;
                if (webRtcManager && typeof detachVideoStream === "function") {
                    detachVideoStream.call(webRtcManager);
                }
            },
            isSameRtcOwned
        );
        if (
            isSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return;
        }
        const reason = deviceErrorReason(err);
        if (
            isSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return;
        }
        AppUI.showModal(`Could not start the camera: ${reason}`);
    }
}

async function startScreenCapture() {
    const sessionAtStart = endSessionCount;
    const screenAttempt = ++screenCaptureAttempt;
    const videoAttemptCountAtStart = AppStateAttemptCounts.videoAttempt;
    let videoAttemptAtStart;
    try {
        const desc = Object.getOwnPropertyDescriptor(AppState, "videoAttempt");
        if (desc && "value" in desc && typeof desc.value === "number" && Number.isFinite(desc.value)) {
            videoAttemptAtStart = desc.value;
        }
    } catch {
        // Ignore descriptor lookup errors; private attempt counts still guard supersession.
    }
    const isPrePickerStale = () =>
        endSessionCount !== sessionAtStart ||
        screenCaptureAttempt !== screenAttempt ||
        AppStateAttemptCounts.videoAttempt !== videoAttemptCountAtStart ||
        (videoAttemptAtStart !== undefined && isAttemptDataValueSuperseded("videoAttempt", videoAttemptAtStart));
    const isPrePickerOwned = () => !isPrePickerStale();
    /** @type {LiveScreenManager | null | undefined} */
    let screen = null;
    let startPromise;
    const stopStaleScreenCapture = (requireSameSession = false) => {
        const canStop = () =>
            screenAttempt === screenCaptureAttempt && (!requireSameSession || endSessionCount === sessionAtStart);
        if (!canStop()) return;
        runCleanupStep(
            "screen.stopCapture",
            () => {
                const stopCapture = screen?.stopCapture;
                if (!canStop()) return;
                if (screen && typeof stopCapture === "function") {
                    stopCapture.call(screen);
                }
            },
            canStop
        );
    };
    try {
        screen = AppState.liveScreenManager;
        if (isPrePickerStale()) return;
        const startCapture = screen?.startCapture;
        if (isPrePickerStale()) return;
        if (!screen || typeof startCapture !== "function") {
            throw new Error("Screen capture is not available");
        }
        const intervalMs = videoIntervalMs();
        if (isPrePickerStale()) return;
        screen.intervalMs = intervalMs;
        if (isPrePickerStale()) return;
        const resumeAtSendFrames = resumeAttempt;
        const sendFrames = !webRtcManagerIfActive() && resumeAttempt === resumeAtSendFrames;
        if (isPrePickerStale()) return;
        // False: the session ended or the camera started while the picker
        // was open, and the pick was dropped.
        startPromise = startCapture.call(screen, { sendFrames });
        if (isPrePickerStale()) {
            if (startPromise && (typeof startPromise === "object" || typeof startPromise === "function")) {
                let isNative = false;
                let suppressedNative = false;
                /** @type {(() => void) | undefined} */
                let done;
                const settled = new Promise((resolve) => {
                    done = () => resolve(undefined);
                });
                isNative = attachScriptNativePromiseHandlers(
                    startPromise,
                    (lateStarted) => {
                        if (lateStarted) stopStaleScreenCapture();
                        if (done) done();
                    },
                    () => {
                        if (done) done();
                    }
                );
                if (!isNative) {
                    // Non-Promise thenable or hostile constructor: suppress any rejected native
                    // Promise and skip stale invocation.
                    suppressedNative = suppressScriptNativePromiseRejection(startPromise);
                }
                if (isNative) {
                    await settled;
                } else if (!suppressedNative && !hasPossibleScriptThenProperty(startPromise)) {
                    stopStaleScreenCapture();
                }
            } else if (startPromise) {
                stopStaleScreenCapture();
            }
            return;
        }
        const startResult = await awaitOwnedValue(startPromise, isPrePickerOwned, {
            fallbackNativePromise: true,
            onSupersededValue: (lateStarted) => {
                if (lateStarted) stopStaleScreenCapture();
            },
        });
        const started = startResult.value;
        if (startResult.superseded) return;
        if (!started) return;
        if (isPrePickerStale()) {
            stopStaleScreenCapture();
            return;
        }
    } catch (err) {
        let stale = isPrePickerStale();
        const observeStale = () => {
            if (!stale && isPrePickerStale()) {
                stale = true;
            }
        };
        suppressScriptNativePromiseRejection(startPromise, observeStale);
        if (stale || isPrePickerStale()) return;
        const modalOpenBeforeError = modalOpenAttemptCount;
        const dialogGenBeforeError = showModalGeneration;
        const name = errorName(err);
        if (
            isPrePickerStale() ||
            modalOpenAttemptCount !== modalOpenBeforeError ||
            showModalGeneration !== dialogGenBeforeError
        ) {
            return;
        }
        // NotAllowedError means the user closed the picker.
        if (name !== "NotAllowedError") {
            const reason = deviceErrorReason(err);
            if (
                isPrePickerStale() ||
                modalOpenAttemptCount !== modalOpenBeforeError ||
                showModalGeneration !== dialogGenBeforeError
            ) {
                return;
            }
            AppUI.showModal(`Could not share the screen: ${reason}`);
        }
        return;
    }
    const expectedAttemptCount = AppStateAttemptCounts.videoAttempt + 1;
    let attempt = 0;
    let attemptCount = 0;
    let hasAttempt = false;
    const isStale = () =>
        endSessionCount !== sessionAtStart ||
        isAttemptStale("videoAttempt", attempt, attemptCount) ||
        endSessionCount !== sessionAtStart;
    const isSuperseded = () =>
        endSessionCount !== sessionAtStart ||
        (hasAttempt
            ? isAttemptSuperseded("videoAttempt", attempt, attemptCount)
            : AppStateAttemptCounts.videoAttempt !== expectedAttemptCount) ||
        endSessionCount !== sessionAtStart;
    const isOwned = () => !isSuperseded();
    const isNotStale = () => !isStale();
    let attachPromise;
    try {
        // Claim video ownership only after the user picks a screen, so cancelling
        // the picker doesn't invalidate a camera start already in flight.
        ({ attempt, count: attemptCount } = nextAttempt("videoAttempt"));
        hasAttempt = true;
        if (isStale()) {
            stopStaleScreenCapture();
            return;
        }
        setAppState("videoOwner", "screen");
        if (isStale()) {
            stopStaleScreenCapture();
            return;
        }
        // The camera and the screen share the preview, so only one runs at a time.
        runCleanupStep(
            "liveVideoManager.stopWebcam",
            () => {
                const videoManager = AppState.liveVideoManager;
                if (isStale()) return;
                const stopWebcam = videoManager?.stopWebcam;
                if (isStale()) return;
                if (videoManager && typeof stopWebcam === "function") {
                    stopWebcam.call(videoManager);
                }
            },
            isOwned
        );
        if (isStale()) {
            stopStaleScreenCapture();
            return;
        }
        runCleanupStep("showCameraState", () => showCameraState(false), isOwned);
        if (isStale()) {
            stopStaleScreenCapture();
            return;
        }
        // Re-check after the picker: media may have fallen back to WebSocket while
        // it was open, so don't attach to a closed manager.
        const resumeAtRtc = resumeAttempt;
        let staleDuringAttach = false;
        const isSameRtcNotStale = () => {
            if (staleDuringAttach || resumeAttempt !== resumeAtRtc) return false;
            if (!isNotStale()) {
                staleDuringAttach = true;
                return false;
            }
            return resumeAttempt === resumeAtRtc;
        };
        const webRtcManager = webRtcManagerIfActive();
        if (isStale()) {
            stopStaleScreenCapture();
            return;
        }
        if (resumeAttempt === resumeAtRtc) {
            try {
                if (webRtcManager) {
                    const stream = screen.stream;
                    if (isStale()) {
                        stopStaleScreenCapture();
                        return;
                    }
                    if (resumeAttempt === resumeAtRtc) {
                        const attachVideoStream = webRtcManager.attachVideoStream;
                        if (isStale()) {
                            stopStaleScreenCapture();
                            return;
                        }
                        if (resumeAttempt === resumeAtRtc) {
                            if (typeof attachVideoStream !== "function") {
                                throw new Error("WebRTC video attachment is not available");
                            }
                            attachPromise = attachVideoStream.call(webRtcManager, stream);
                            const attachResult = await awaitOwnedValue(attachPromise, isSameRtcNotStale, {
                                fallbackNativePromise: true,
                            });
                            if (staleDuringAttach || isStale()) {
                                stopStaleScreenCapture();
                                return;
                            }
                            if (attachResult.superseded) {
                                if (resumeAttempt === resumeAtRtc) {
                                    stopStaleScreenCapture();
                                    return;
                                }
                            } else if (resumeAttempt === resumeAtRtc) {
                                sendFramesIfWebSocket(screen);
                            }
                        }
                    }
                } else {
                    sendFramesIfWebSocket(screen, null);
                }
            } catch (attachErr) {
                let superseded = staleDuringAttach || isSuperseded();
                let resumeChanged = resumeAttempt !== resumeAtRtc;
                const observeAttachSuperseded = () => {
                    if (resumeAttempt !== resumeAtRtc) {
                        resumeChanged = true;
                    }
                    if (!superseded && isSuperseded()) {
                        superseded = true;
                    }
                };
                suppressScriptNativePromiseRejection(attachPromise, observeAttachSuperseded);
                if (superseded || isSuperseded()) {
                    stopStaleScreenCapture(true);
                    return;
                }
                if (!resumeChanged && resumeAttempt === resumeAtRtc) {
                    throw attachErr;
                }
            }
        }
    } catch (err) {
        let superseded = isSuperseded();
        const observeSuperseded = () => {
            if (!superseded && isSuperseded()) {
                superseded = true;
            }
        };
        suppressScriptNativePromiseRejection(attachPromise, observeSuperseded);
        if (superseded || isSuperseded()) {
            stopStaleScreenCapture(true);
            return;
        }
        const modalOpenBeforeCatch = modalOpenAttemptCount;
        const dialogGenBeforeCatch = showModalGeneration;
        writeAppStateWithFallback("videoOwner", null, "clear videoOwner", isOwned);
        if (isSuperseded()) {
            stopStaleScreenCapture(true);
            return;
        }
        errorScriptQuietly("Failed to attach screen share:", err);
        if (isSuperseded()) {
            stopStaleScreenCapture(true);
            return;
        }
        runCleanupStep(
            "screen.stopCapture",
            () => {
                const stopCapture = screen?.stopCapture;
                if (isSuperseded()) return;
                if (screen && typeof stopCapture === "function") {
                    stopCapture.call(screen);
                }
            },
            isOwned
        );
        if (isSuperseded()) return;
        // The camera stopped above may still sit on the WebRTC sender.
        const resumeAtRtc = resumeAttempt;
        const isSameRtcOwned = () =>
            resumeAttempt === resumeAtRtc && isOwned() && resumeAttempt === resumeAtRtc;
        runCleanupStep(
            "webRtcManager.detachVideoStream",
            () => {
                const activeWebRtc = webRtcManagerIfActive();
                if (!isSameRtcOwned()) return;
                const detachVideoStream = activeWebRtc?.detachVideoStream;
                if (!isSameRtcOwned()) return;
                if (activeWebRtc && typeof detachVideoStream === "function") {
                    detachVideoStream.call(activeWebRtc);
                }
            },
            isSameRtcOwned
        );
        if (
            isSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return;
        }
        const reason = deviceErrorReason(err);
        if (
            isSuperseded() ||
            modalOpenAttemptCount !== modalOpenBeforeCatch ||
            showModalGeneration !== dialogGenBeforeCatch
        ) {
            return;
        }
        AppUI.showModal(`Could not share the screen: ${reason}`);
    }
}

let sendFramesGeneration = 0;

// A start that began over WebRTC can finish after media fell back to the
// WebSocket (e.g. a resume during the prompt). The fallback's
// startSendingFrames() ran before this source had a stream, so start it here.
/**
 * @param {{ startSendingFrames?: () => void } | null | undefined} source
 * @param {G3RtcWebRtcManager | null} [webRtcManager]
 */
function sendFramesIfWebSocket(source, webRtcManager) {
    const sendGen = ++sendFramesGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const videoRecord = snapshotAttempt("videoAttempt");
    const isStillOwned = () =>
        sendFramesGeneration === sendGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart &&
        !isAttemptRecordSuperseded("videoAttempt", videoRecord) &&
        sendFramesGeneration === sendGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    if (!isStillOwned()) return;
    const activeWebRtc = arguments.length > 1 ? webRtcManager : webRtcManagerIfActive();
    if (!isStillOwned() || activeWebRtc || !source) return;
    const startSendingFrames = source.startSendingFrames;
    if (!isStillOwned()) return;
    if (typeof startSendingFrames === "function") {
        startSendingFrames.call(source);
    }
}

let stopVideoTrackCallCount = 0;
/** @type {{ token: number, videoRecord: { count: number, attempt: number | undefined } } | null} */
let lastStopVideoTrackOwnership = null;

// A camera or screen track ended; stop the WebRTC sender if it was sending it,
// so the session (and a renegotiated one after resumption) doesn't keep it.
/**
 * @param {MediaStreamTrack} track
 * @param {"camera" | "screen"} [source]
 */
function stopSendingVideoTrack(track, source) {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const callToken = ++stopVideoTrackCallCount;
    let videoRecord = snapshotAttempt("videoAttempt");
    const hasScalarOwnership = () =>
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart &&
        stopVideoTrackCallCount === callToken;
    const isStillOwned = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("videoAttempt", videoRecord) &&
        hasScalarOwnership();
    if (!isStillOwned()) return;
    // Only invalidate the current videoAttempt if this source actually claimed
    // ownership: an already-ended screen pick before startScreenCapture()
    // claims videoAttempt must not cancel a camera start in flight.
    if (!source || readAppStateWithFallback("videoOwner", null) === source) {
        if (!isStillOwned()) return;
        videoRecord = bumpAttempt("videoAttempt", "increment videoAttempt", hasScalarOwnership);
        if (!isStillOwned()) return;
        writeAppStateWithFallback("videoOwner", null, "clear videoOwner", isStillOwned);
    }
    if (!isStillOwned()) return;
    runCleanupStep(
        "webRtcManager.detachVideoStream",
        () => {
            const api = AppState.geminiLiveApi;
            if (!isStillOwned()) return;
            const webRtcManager = api?.webRtcManager;
            if (!isStillOwned() || !webRtcManager) return;
            const videoTrack = webRtcManager.videoTrack;
            if (!isStillOwned() || !videoTrack) return;
            if (videoTrack !== track && videoTrack.readyState !== "ended") return;
            if (!isStillOwned()) return;
            const detachVideoStream = webRtcManager.detachVideoStream;
            if (isStillOwned() && typeof detachVideoStream === "function") {
                detachVideoStream.call(webRtcManager);
            }
        },
        isStillOwned
    );
    if (isStillOwned()) {
        lastStopVideoTrackOwnership = { token: callToken, videoRecord };
    }
}

function cameraBtnClick() {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isSameConnection = () => endSessionCount === sessionAtStart && resumeAttempt === resumeAtStart;
    const videoBump = bumpAttempt("videoAttempt", "increment videoAttempt", isSameConnection);
    const isStillOwned = () =>
        isSameConnection() && !isAttemptRecordSuperseded("videoAttempt", videoBump) && isSameConnection();
    if (!isStillOwned()) return;
    writeAppStateWithFallback("videoOwner", null, "clear videoOwner", isStillOwned);
    if (!isStillOwned()) return;
    runCleanupStep(
        "webRtcManager.detachVideoStream",
        () => {
            const webRtcManager = webRtcManagerIfActive();
            if (!isStillOwned() || !webRtcManager) return;
            const detachVideoStream = webRtcManager.detachVideoStream;
            if (isStillOwned() && typeof detachVideoStream === "function") {
                detachVideoStream.call(webRtcManager);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "liveVideoManager.stopWebcam",
        () => {
            const videoManager = AppState.liveVideoManager;
            if (!isStillOwned() || !videoManager) return;
            const stopWebcam = videoManager.stopWebcam;
            if (isStillOwned() && typeof stopWebcam === "function") {
                stopWebcam.call(videoManager);
            }
        },
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep("showCameraState", () => showCameraState(false), isStillOwned);
}

function cameraOffBtnClick() {
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const videoRecord = snapshotAttempt("videoAttempt");
    const cameraStateGenBefore = cameraStateGeneration;
    const hasSessionOwnership = () =>
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    if (
        !hasSessionOwnership() ||
        isAttemptRecordSuperseded("videoAttempt", videoRecord) ||
        !hasSessionOwnership()
    ) {
        return;
    }
    showCameraState(true);
    if (
        !hasSessionOwnership() ||
        cameraStateGeneration !== cameraStateGenBefore + 1 ||
        isAttemptRecordSuperseded("videoAttempt", videoRecord) ||
        !hasSessionOwnership() ||
        cameraStateGeneration !== cameraStateGenBefore + 1
    ) {
        return;
    }
    startCameraCapture();
}

function screenShareBtnClick() {
    startScreenCapture();
}

let cameraSelectionGeneration = 0;

function newCameraSelected() {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const selectionGen = ++cameraSelectionGeneration;
    const videoRecord = snapshotAttempt("videoAttempt");
    const hasScalarOwnership = () =>
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart &&
        cameraSelectionGeneration === selectionGen;
    const isStillOwned = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("videoAttempt", videoRecord) &&
        hasScalarOwnership();
    if (!isStillOwned()) return;
    const videoManager = /** @type {LiveVideoManager | null | undefined} */ (readProp(AppState, "liveVideoManager"));
    if (!isStillOwned()) return;
    if (videoManager) {
        runCleanupStep(
            "set camera deviceId",
            () => {
                const deviceId = AppUI.getValue("cameraSource") || null;
                if (!isStillOwned()) return;
                videoManager.deviceId = deviceId;
            },
            isStillOwned
        );
    }
    if (!isStillOwned()) return;
    if (isCameraOn() && isStillOwned()) {
        startCameraCapture();
    }
}

let micSelectionGeneration = 0;

function newMicSelected() {
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const selectionGen = ++micSelectionGeneration;
    const micRecord = snapshotAttempt("micAttempt");
    const hasScalarOwnership = () =>
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart &&
        micSelectionGeneration === selectionGen;
    const isStillOwned = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("micAttempt", micRecord) &&
        hasScalarOwnership();
    if (!isStillOwned()) return;
    const audioInput = /** @type {LiveAudioInputManager | null | undefined} */ (
        readProp(AppState, "liveAudioInputManager")
    );
    if (!isStillOwned()) return;
    if (audioInput) {
        runCleanupStep(
            "set microphone deviceId",
            () => {
                const deviceId = AppUI.getValue("audioSource") || null;
                if (!isStillOwned()) return;
                audioInput.deviceId = deviceId;
            },
            isStillOwned
        );
    }
    if (!isStillOwned()) return;
    if (!isMicOn() || !isStillOwned()) return;
    cancelTurnStart();
    if (!isStillOwned()) return;
    startAudioInput();
}

// --- Device Enumeration ---
/**
 * @param {string} deviceType
 * @param {string} fallbackName
 * @param {() => boolean} [isStillOwned]
 * @returns {Promise<{id: string, name: string}[]>}
 */
async function getAvailableDevices(deviceType, fallbackName, isStillOwned) {
    if (isStillOwned && !isStillOwned()) return [];
    const safeFallbackName = formatScriptLabel(fallbackName, "Device");
    const isDevicesOwned = typeof isStillOwned === "function" ? isStillOwned : () => true;
    let devicesPromise;
    try {
        const nav = globalThis.navigator;
        if (isStillOwned && !isStillOwned()) return [];
        const mediaDevices = nav ? nav.mediaDevices : null;
        if (isStillOwned && !isStillOwned()) return [];
        const enumerateDevices = mediaDevices ? mediaDevices.enumerateDevices : null;
        if (isStillOwned && !isStillOwned()) return [];
        if (!mediaDevices || typeof enumerateDevices !== "function") {
            return [];
        }
        devicesPromise = enumerateDevices.call(mediaDevices);
        if (!isDevicesOwned()) {
            suppressScriptNativePromiseRejection(devicesPromise);
            return [];
        }
        const devicesResult = await awaitOwnedValue(devicesPromise, isDevicesOwned);
        if (devicesResult.superseded || (isStillOwned && !isStillOwned())) return [];
        const allDevices = /** @type {MediaDeviceInfo[]} */ (devicesResult.value);
        if (!isArrayValue(allDevices)) {
            return [];
        }
        /** @type {{id: string, name: string}[]} */
        const devices = [];
        const deviceCount = arrayLength(allDevices);
        if (isStillOwned && !isStillOwned()) return [];
        for (let i = 0; i < deviceCount; i++) {
            if (isStillOwned && !isStillOwned()) return [];
            let device;
            try {
                device = allDevices[i];
            } catch {
                if (isStillOwned && !isStillOwned()) return [];
                continue;
            }
            if (isStillOwned && !isStillOwned()) return [];
            if (!device || typeof device !== "object") continue;
            let kind;
            let deviceId;
            let label;
            try {
                kind = device.kind;
                if (isStillOwned && !isStillOwned()) return [];
                if (kind !== deviceType) continue;
                deviceId = device.deviceId;
                if (isStillOwned && !isStillOwned()) return [];
                label = device.label;
                if (isStillOwned && !isStillOwned()) return [];
            } catch {
                if (isStillOwned && !isStillOwned()) return [];
                continue;
            }
            devices.push({
                id: typeof deviceId === "string" ? deviceId : "",
                // Labels (and IDs) are blank until the user grants access.
                name: (typeof label === "string" && label) || `${safeFallbackName} ${devices.length + 1}`,
            });
        }
        return devices;
    } catch (error) {
        let supersededBeforeSuppress = false;
        let ownershipThrew = false;
        const observeSuperseded = () => {
            if (supersededBeforeSuppress || ownershipThrew || !isStillOwned) return;
            try {
                if (!isStillOwned()) {
                    supersededBeforeSuppress = true;
                }
            } catch {
                ownershipThrew = true;
            }
        };
        try {
            supersededBeforeSuppress = Boolean(isStillOwned && !isStillOwned());
        } catch (ownershipError) {
            ownershipThrew = true;
            throw ownershipError;
        } finally {
            suppressScriptNativePromiseRejection(devicesPromise, observeSuperseded);
        }
        if (supersededBeforeSuppress || (isStillOwned && !isStillOwned())) return [];
        errorScriptQuietly("Error enumerating media devices:", error);
        return [];
    }
}

/** @type {WeakMap<object, number>} */
const materialSelectGeneration = new WeakMap();

/**
 * @param {{id: string, name: string}[]} allOptions
 * @param {any} selectElement
 * @param {() => boolean} [isCallerOwned]
 */
function setMaterialSelect(allOptions, selectElement, isCallerOwned) {
    if (!selectElement || (typeof selectElement !== "object" && typeof selectElement !== "function")) return;
    if (isCallerOwned && !isCallerOwned()) return;
    const selectGen = (materialSelectGeneration.get(selectElement) || 0) + 1;
    materialSelectGeneration.set(selectElement, selectGen);
    const isStillOwned = () =>
        materialSelectGeneration.get(selectElement) === selectGen && (!isCallerOwned || isCallerOwned());
    /** @type {{id: string, name: string}[]} */
    const options = [];
    if (isArrayValue(allOptions)) {
        const optionCount = arrayLength(allOptions);
        if (!isStillOwned()) return;
        for (let i = 0; i < optionCount; i++) {
            let o;
            try {
                o = allOptions[i];
            } catch (error) {
                if (!isStillOwned()) return;
                errorScriptQuietly("Failed to read select option:", error);
                if (!isStillOwned()) return;
                continue;
            }
            if (!isStillOwned()) return;
            if (!o || typeof o !== "object") continue;
            try {
                const id = o.id;
                if (!isStillOwned()) return;
                const name = o.name;
                if (!isStillOwned()) return;
                options.push({ id, name });
            } catch (error) {
                if (!isStillOwned()) return;
                errorScriptQuietly("Failed to read select option:", error);
                if (!isStillOwned()) return;
            }
        }
    }
    if (!isStillOwned()) return;
    // Keep the current choice if it still exists; otherwise show the first.
    let previousValue;
    try {
        previousValue = selectElement.value;
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to read select value:", error);
    }
    if (!isStillOwned()) return;
    const selectedId = options.some((o) => o.id === previousValue)
        ? previousValue
        : options.length > 0
            ? options[0].id
            : "";
    try {
        const replaceChildren = selectElement.replaceChildren;
        if (!isStillOwned()) return;
        if (typeof replaceChildren === "function") {
            replaceChildren.call(selectElement); // Clean old options securely
        }
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to clear select options:", error);
    }
    if (!isStillOwned()) return;
    try {
        const doc = globalThis.document;
        if (!isStillOwned()) return;
        const createElement = doc ? doc.createElement : null;
        if (!isStillOwned()) return;
        const appendChild = typeof createElement === "function" ? selectElement.appendChild : null;
        if (!isStillOwned()) return;
        if (doc && typeof createElement === "function" && typeof appendChild === "function") {
            for (const optionData of options) {
                const option = /** @type {FormControl | null} */ (createElement.call(doc, "md-select-option"));
                if (!isStillOwned()) return;
                if (!option || typeof option !== "object") continue;
                option.value = optionData.id;
                if (!isStillOwned()) return;

                const slotDiv = createElement.call(doc, "div");
                if (!isStillOwned()) return;
                if (slotDiv && typeof slotDiv === "object") {
                    const optionAppendChild = option.appendChild;
                    if (!isStillOwned()) return;
                    if (typeof optionAppendChild === "function") {
                        slotDiv.slot = "headline";
                        if (!isStillOwned()) return;
                        slotDiv.textContent = optionData.name; // Secure against XSS
                        if (!isStillOwned()) return;
                        optionAppendChild.call(option, slotDiv);
                        if (!isStillOwned()) return;
                    }
                }

                appendChild.call(selectElement, option);
                if (!isStillOwned()) return;
            }
        }
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to populate select options:", error);
    }
    if (!isStillOwned()) return;
    // The select registers new options asynchronously; setting its value
    // after that updates the displayed text too.
    try {
        selectElement.value = selectedId;
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to set select value:", error);
        return;
    }
    if (!isStillOwned()) return;
    let rafDisarmed = false;
    const isRafStillOwned = () => !rafDisarmed && isStillOwned();
    try {
        const raf = globalThis.requestAnimationFrame;
        if (!isStillOwned()) return;
        if (typeof raf === "function") {
            raf.call(globalThis, () => {
                if (!isRafStillOwned()) return;
                try {
                    const currentValue = selectElement.value;
                    if (!isRafStillOwned()) return;
                    if (currentValue === selectedId) selectElement.value = selectedId;
                } catch (error) {
                    if (!isRafStillOwned()) return;
                    errorScriptQuietly("Failed to sync select value:", error);
                }
            });
        }
    } catch (error) {
        rafDisarmed = true;
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to schedule select value sync:", error);
    }
}

async function refreshDeviceLists() {
    // Plugging in a headset fires several device changes; a slow enumeration
    // from an earlier one must not replace the list a later one read.
    let attempt = 0;
    let attemptCount = AppStateAttemptCounts.deviceListAttempt + 1;
    let hasAttempt = false;
    try {
        ({ attempt, count: attemptCount } = nextAttempt("deviceListAttempt"));
        hasAttempt = true;
    } catch (error) {
        if (AppStateAttemptCounts.deviceListAttempt === attemptCount) {
            errorScriptQuietly("Failed to track device list refresh attempt:", error);
        }
    }
    const isSuperseded = () =>
        AppStateAttemptCounts.deviceListAttempt !== attemptCount ||
        (hasAttempt && isAttemptSuperseded("deviceListAttempt", attempt, attemptCount));
    const isOwned = () => !isSuperseded();
    if (isSuperseded()) {
        return;
    }
    const [cameras, mics] = await Promise.all([
        getAvailableDevices("videoinput", "Camera", isOwned),
        getAvailableDevices("audioinput", "Microphone", isOwned),
    ]);
    if (isSuperseded()) {
        return;
    }
    const cameraSource = AppUI.getElement("cameraSource");
    if (isSuperseded()) {
        return;
    }
    runCleanupStep(
        "setMaterialSelect(cameraSource)",
        () => {
            setMaterialSelect(cameras, cameraSource, isOwned);
        },
        isOwned
    );
    if (isSuperseded()) {
        return;
    }
    const audioSource = AppUI.getElement("audioSource");
    if (isSuperseded()) {
        return;
    }
    runCleanupStep(
        "setMaterialSelect(audioSource)",
        () => {
            setMaterialSelect(mics, audioSource, isOwned);
        },
        isOwned
    );
}

function refreshDeviceListsSafely() {
    refreshDeviceLists().catch((error) => warnScriptQuietly("Could not refresh device lists:", error));
}

// --- App Lifecycle Handlers (Connect / Disconnect) ---
const CONNECTION_ANNOUNCEMENTS = {
    disconnected: "Disconnected",
    connecting: "Connecting",
    connected: "Connected",
};
let lastConnectionAnnouncement = "";
let connectionAnnouncementGeneration = 0;
let appStatusGeneration = 0;

/**
 * Puts a connection change in the status live region for screen readers.
 * "Model speaking" counts as connected: announcing every model turn would
 * talk over the model.
 */
function announceConnectionStatus(status) {
    const key = status === "speaking" ? "connected" : status;
    if (typeof key !== "string" || !Object.hasOwn(CONNECTION_ANNOUNCEMENTS, key)) return;
    const text = CONNECTION_ANNOUNCEMENTS[key];
    if (!text || text === lastConnectionAnnouncement) return;
    const announcementGen = ++connectionAnnouncementGeneration;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const prevAnnouncement = lastConnectionAnnouncement;
    const isCurrentAnnouncement = () =>
        connectionAnnouncementGeneration === announcementGen &&
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart;
    lastConnectionAnnouncement = text;
    const announcer = AppUI.getElement("connection-announcer");
    if (!isCurrentAnnouncement()) {
        if (connectionAnnouncementGeneration === announcementGen) {
            lastConnectionAnnouncement = prevAnnouncement;
        }
        return;
    }
    if (!announcer) return;
    try {
        announcer.textContent = text;
    } catch (error) {
        if (!isCurrentAnnouncement()) {
            if (connectionAnnouncementGeneration === announcementGen) {
                lastConnectionAnnouncement = prevAnnouncement;
            }
            return;
        }
        errorScriptQuietly("Failed to update text for #connection-announcer:", error);
    }
}

function setAppStatus(status) {
    const statusGen = ++appStatusGeneration;
    const sessionAtStart = endSessionCount;
    const resumeAtStart = resumeAttempt;
    const isCurrentStatus = () =>
        appStatusGeneration === statusGen &&
        endSessionCount === sessionAtStart &&
        resumeAttempt === resumeAtStart;
    announceConnectionStatus(status);
    if (!isCurrentStatus()) return;
    setOwnedHidden(AppUI, "disconnected", true, isCurrentStatus);
    if (!isCurrentStatus()) return;
    setOwnedHidden(AppUI, "connecting", true, isCurrentStatus);
    if (!isCurrentStatus()) return;
    setOwnedHidden(AppUI, "connected", true, isCurrentStatus);
    if (!isCurrentStatus()) return;
    setOwnedHidden(AppUI, "speaking", true, isCurrentStatus);
    if (!isCurrentStatus()) return;

    switch (status) {
        case "disconnected": {
            setOwnedHidden(AppUI, "disconnected", false, isCurrentStatus);
            if (!isCurrentStatus()) return;
            setOwnedDisabled(AppUI, "connectBtn", false, isCurrentStatus);
            if (!isCurrentStatus()) return;
            setOwnedDisabled(AppUI, "disconnectBtn", true, isCurrentStatus);
            if (!isCurrentStatus()) return;

            const videoOutputManager = /** @type {LiveVideoOutputManager | null | undefined} */ (
                readProp(AppState, "liveVideoOutputManager")
            );
            if (!isCurrentStatus()) return;
            if (videoOutputManager) {
                try {
                    const getRecordings = videoOutputManager.getRecordings;
                    if (!isCurrentStatus()) return;
                    const recordings =
                        typeof getRecordings === "function" ? getRecordings.call(videoOutputManager) : [];
                    if (!isCurrentStatus()) return;
                    const stamp = Date.now();
                    const recordingCount = isArrayValue(recordings) ? arrayLength(recordings) : 0;
                    if (!isCurrentStatus()) return;
                    if (recordingCount === 1) {
                        const firstRecording = recordings[0];
                        if (!isCurrentStatus()) return;
                        downloadBlob(firstRecording, `received_video_${stamp}.mp4`, isCurrentStatus);
                    } else if (recordingCount > 1) {
                        const doc = globalThis.document ?? null;
                        if (!isCurrentStatus()) return;
                        const createElement = doc ? doc.createElement : null;
                        if (!isCurrentStatus()) return;
                        const urlApi = globalThis.URL ?? null;
                        if (!isCurrentStatus()) return;
                        const createObjectURL = urlApi ? urlApi.createObjectURL : null;
                        if (!isCurrentStatus()) return;
                        if (
                            doc &&
                            typeof createElement === "function" &&
                            urlApi &&
                            typeof createObjectURL === "function"
                        ) {
                            // Several automatic downloads trigger the browser's
                            // "download multiple files" prompt; offer links instead.
                            // Not newSystemMessage: collapsing into an earlier such
                            // line would replace its text, links included.
                            const line = addMessageToChat("Saved avatar video:", "system", { doc, createElement });
                            if (!isCurrentStatus()) return;
                            const appendToLine = line ? line.append : null;
                            if (!isCurrentStatus()) return;
                            if (line && typeof appendToLine === "function") {
                                /** @type {((url: string) => void) | null | undefined} */
                                let revokeObjectURL;
                                const revokeUrl = (/** @type {string | null} */ blobUrl) => {
                                    if (!blobUrl) return;
                                    try {
                                        if (revokeObjectURL === undefined) {
                                            const revokeFn = urlApi.revokeObjectURL;
                                            revokeObjectURL = typeof revokeFn === "function" ? revokeFn : null;
                                        }
                                        if (revokeObjectURL) {
                                            revokeObjectURL.call(urlApi, blobUrl);
                                        }
                                    } catch {
                                        // Ignore revocation errors during cleanup.
                                    }
                                };
                                const expireSupersededLink = (
                                    /** @type {HTMLAnchorElement} */ staleLink,
                                    /** @type {string | null} */ blobUrl
                                ) => {
                                    const isLinkObj = Boolean(
                                        staleLink && (typeof staleLink === "object" || typeof staleLink === "function")
                                    );
                                    if (!isLinkObj || !revokedSavedVideoLinks.has(staleLink)) {
                                        if (isLinkObj) {
                                            revokedSavedVideoLinks.add(staleLink);
                                        }
                                        revokeUrl(blobUrl);
                                    }
                                    if (!isLinkObj || !expiredSavedVideoLinks.has(staleLink)) {
                                        try {
                                            const removeAttribute = staleLink.removeAttribute;
                                            if (typeof removeAttribute === "function") {
                                                removeAttribute.call(staleLink, "href");
                                            }
                                        } catch {
                                            // Ignore link cleanup errors after supersession.
                                        }
                                    }
                                };
                                /** @type {unknown} */
                                let savedLinks = null;
                                let savedLinksLoaded = false;
                                let expectedSavedLinksGen = savedVideoLinksGeneration;
                                const isSavingLinks = () =>
                                    isCurrentStatus() && savedVideoLinksGeneration === expectedSavedLinksGen;
                                for (let i = 0; i < recordingCount; i++) {
                                    if (!isSavingLinks()) break;
                                    /** @type {string | null} */
                                    let url = null;
                                    let appended = false;
                                    try {
                                        const link = /** @type {HTMLAnchorElement | null} */ (
                                            createElement.call(doc, "a")
                                        );
                                        if (!isSavingLinks()) break;
                                        if (!link) continue;
                                        const chunk = recordings[i];
                                        if (!isSavingLinks()) break;
                                        url = createObjectURL.call(urlApi, chunk);
                                        if (!isSavingLinks()) {
                                            revokeUrl(url);
                                            break;
                                        }
                                        link.href = url;
                                        if (!isSavingLinks()) {
                                            revokeUrl(url);
                                            break;
                                        }
                                        link.download = `received_video_${stamp}_part${i + 1}.mp4`;
                                        if (!isSavingLinks()) {
                                            revokeUrl(url);
                                            break;
                                        }
                                        link.textContent = `part ${i + 1}`;
                                        if (!isSavingLinks()) {
                                            revokeUrl(url);
                                            break;
                                        }
                                        appendToLine.call(line, " ", link);
                                        appended = true;
                                        if (!isSavingLinks()) {
                                            expireSupersededLink(link, url);
                                            break;
                                        }
                                        let superseded = false;
                                        try {
                                            if (!savedLinksLoaded) {
                                                savedLinksLoaded = true;
                                                savedLinks = readProp(ChatState, "savedVideoLinks");
                                                if (!isSavingLinks()) {
                                                    superseded = true;
                                                }
                                            }
                                            if (superseded) {
                                                expireSupersededLink(link, url);
                                                break;
                                            }
                                            if (!isArrayValue(savedLinks)) {
                                                const nextLinks = [link];
                                                expectedSavedLinksGen = ++savedVideoLinksGeneration;
                                                setSavedVideoLinks(nextLinks);
                                                if (!isSavingLinks()) {
                                                    expireSupersededLink(link, url);
                                                    break;
                                                }
                                                savedLinks = nextLinks;
                                            } else {
                                                let pushed = false;
                                                try {
                                                    const pushFn = readProp(savedLinks, "push");
                                                    if (!isSavingLinks()) {
                                                        superseded = true;
                                                    } else if (typeof pushFn === "function") {
                                                        expectedSavedLinksGen = ++savedVideoLinksGeneration;
                                                        pushFn.call(savedLinks, link);
                                                        pushed = true;
                                                        if (!isSavingLinks()) {
                                                            superseded = true;
                                                        }
                                                    }
                                                } catch {
                                                    if (!isSavingLinks()) {
                                                        superseded = true;
                                                    }
                                                    // Fall back to replacing frozen/read-only array below.
                                                }
                                                if (superseded) {
                                                    expireSupersededLink(link, url);
                                                    break;
                                                }
                                                if (!pushed) {
                                                    /** @type {HTMLAnchorElement[]} */
                                                    const existing = [];
                                                    const existingCount = arrayLength(savedLinks);
                                                    if (!isSavingLinks()) {
                                                        superseded = true;
                                                    }
                                                    for (let j = 0; !superseded && j < existingCount; j++) {
                                                        try {
                                                            const hasSlot = j in /** @type {object} */ (savedLinks);
                                                            if (!isSavingLinks()) {
                                                                superseded = true;
                                                                break;
                                                            }
                                                            if (hasSlot) {
                                                                const existingLink =
                                                                    /** @type {HTMLAnchorElement[]} */ (savedLinks)[j];
                                                                if (!isSavingLinks()) {
                                                                    superseded = true;
                                                                    break;
                                                                }
                                                                existing.push(existingLink);
                                                            }
                                                        } catch {
                                                            if (!isSavingLinks()) {
                                                                superseded = true;
                                                                break;
                                                            }
                                                            // Skip unreadable savedVideoLinks slot.
                                                        }
                                                    }
                                                    if (superseded || !isSavingLinks()) {
                                                        expireSupersededLink(link, url);
                                                        break;
                                                    }
                                                    existing.push(link);
                                                    expectedSavedLinksGen = ++savedVideoLinksGeneration;
                                                    setSavedVideoLinks(existing);
                                                    if (!isSavingLinks()) {
                                                        expireSupersededLink(link, url);
                                                        break;
                                                    }
                                                    savedLinks = existing;
                                                }
                                            }
                                        } catch (trackError) {
                                            if (!isSavingLinks()) {
                                                expireSupersededLink(link, url);
                                                break;
                                            }
                                            expectedSavedLinksGen = ++savedVideoLinksGeneration;
                                            savedVideoLinksFallback.push(link);
                                            errorScriptQuietly("Failed to track saved avatar video link:", trackError);
                                        }
                                    } catch (error) {
                                        if (url && !appended) {
                                            revokeUrl(url);
                                        }
                                        if (!isSavingLinks()) break;
                                        errorScriptQuietly("Failed to save avatar video:", error);
                                        if (!isSavingLinks()) break;
                                    }
                                }
                            }
                        }
                    }
                } catch (error) {
                    if (isCurrentStatus()) {
                        errorScriptQuietly("Failed to save avatar video:", error);
                    }
                } finally {
                    if (isCurrentStatus()) {
                        try {
                            const clearRecordedChunks = videoOutputManager.clearRecordedChunks;
                            if (isCurrentStatus() && typeof clearRecordedChunks === "function") {
                                clearRecordedChunks.call(videoOutputManager);
                            }
                        } catch (error) {
                            if (isCurrentStatus()) {
                                errorScriptQuietly("Failed to clear recorded video chunks:", error);
                            }
                        }
                    }
                }
            }
            break;
        }
        case "connecting":
            setOwnedHidden(AppUI, "connecting", false, isCurrentStatus);
            if (!isCurrentStatus()) return;
            setOwnedDisabled(AppUI, "connectBtn", true, isCurrentStatus);
            if (!isCurrentStatus()) return;
            // Disconnect cancels a connect that is taking too long.
            setOwnedDisabled(AppUI, "disconnectBtn", false, isCurrentStatus);
            break;
        case "connected":
            setOwnedHidden(AppUI, "connected", false, isCurrentStatus);
            if (!isCurrentStatus()) return;
            setOwnedDisabled(AppUI, "connectBtn", true, isCurrentStatus);
            if (!isCurrentStatus()) return;
            setOwnedDisabled(AppUI, "disconnectBtn", false, isCurrentStatus);
            break;
        case "speaking":
            setOwnedHidden(AppUI, "speaking", false, isCurrentStatus);
            break;
        default:
            break;
    }
}

/** Frees the last session's saved-video blobs; their links become plain text. */
function releaseSavedVideoLinks() {
    const releaseGen = ++savedVideoLinksGeneration;
    const statusAtStart = appStatusGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        savedVideoLinksGeneration === releaseGen &&
        appStatusGeneration === statusAtStart &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    /** @type {unknown} */
    let links = null;
    try {
        links = ChatState.savedVideoLinks;
    } catch {
        // Continue to reset ChatState.savedVideoLinks below.
    }
    if (!isStillOwned()) return;
    try {
        setSavedVideoLinks([]);
    } catch {
        // Ignore unwritable ChatState.savedVideoLinks.
    }
    if (!isStillOwned()) return;
    const publicLength = isArrayValue(links) ? arrayLength(links) : 0;
    if (!isStillOwned()) return;
    const fallbackLinks = savedVideoLinksFallback;
    savedVideoLinksFallback = [];
    if (!publicLength && !fallbackLinks.length) return;
    /** @type {typeof URL | null} */
    let urlApi = null;
    /** @type {((url: string) => void) | null} */
    let revokeObjectURL = null;
    let urlResolved = false;

    /**
     * @param {unknown} rawLink
     * @returns {boolean}
     */
    const expireLink = (rawLink) => {
        if (!isStillOwned()) return false;
        if (!rawLink || (typeof rawLink !== "object" && typeof rawLink !== "function")) return true;
        if (expiredSavedVideoLinks.has(rawLink) || expiringSavedVideoLinks.has(rawLink)) return true;
        const link = /** @type {HTMLAnchorElement} */ (rawLink);
        if (!revokedSavedVideoLinks.has(rawLink)) {
            expiringSavedVideoLinks.add(rawLink);
            /** @type {unknown} */
            let href = null;
            let shouldRevoke = false;
            try {
                try {
                    href = link.href;
                } catch {
                    // Keep href null when link.href getter throws.
                }
                if (!isStillOwned()) return false;
                if (typeof href === "string" && href.trim()) {
                    if (!urlResolved) {
                        urlResolved = true;
                        try {
                            const candidateUrl = globalThis.URL;
                            if (!isStillOwned()) return false;
                            if (candidateUrl) {
                                urlApi = candidateUrl;
                                const revokeFn = urlApi.revokeObjectURL;
                                if (!isStillOwned()) return false;
                                if (typeof revokeFn === "function") {
                                    revokeObjectURL = revokeFn;
                                }
                            }
                        } catch {
                            // Continue expiring links even when URL / URL.revokeObjectURL lookup throws.
                        }
                        if (!isStillOwned()) return false;
                    }
                    shouldRevoke = Boolean(urlApi && revokeObjectURL);
                }
            } finally {
                expiringSavedVideoLinks.delete(rawLink);
            }
            if (shouldRevoke && urlApi && revokeObjectURL) {
                revokedSavedVideoLinks.add(rawLink);
                try {
                    revokeObjectURL.call(urlApi, /** @type {string} */ (href));
                } catch {
                    // Continue expiring links and releasing remaining blob URLs.
                }
                if (!isStillOwned()) return false;
            }
        }
        expiringSavedVideoLinks.add(rawLink);
        let domMutated = false;
        try {
            try {
                const removeAttribute = link.removeAttribute;
                if (!isStillOwned()) return false;
                if (typeof removeAttribute === "function") {
                    domMutated = true;
                    removeAttribute.call(link, "href");
                    if (!isStillOwned()) return false;
                    removeAttribute.call(link, "download");
                    if (!isStillOwned()) return false;
                }
                const currentText = link.textContent;
                if (!isStillOwned()) return false;
                const baseText = typeof currentText === "string" ? currentText : "";
                domMutated = true;
                link.textContent = `${baseText} (expired)`;
            } catch {
                // Ignore DOM errors on detached or stubbed link elements.
            }
            const owned = isStillOwned();
            if (owned || domMutated) {
                expiredSavedVideoLinks.add(rawLink);
            }
            return owned;
        } finally {
            if (domMutated) {
                expiredSavedVideoLinks.add(rawLink);
            }
            expiringSavedVideoLinks.delete(rawLink);
        }
    };

    if (publicLength) {
        const linkList = /** @type {unknown[]} */ (links);
        for (let i = 0; i < publicLength; i++) {
            if (!isStillOwned()) return;
            /** @type {unknown} */
            let link;
            try {
                link = linkList[i];
            } catch {
                if (!isStillOwned()) return;
                continue;
            }
            if (!isStillOwned()) return;
            if (!expireLink(link)) return;
        }
    }
    for (let i = 0; i < fallbackLinks.length; i++) {
        if (!isStillOwned()) return;
        if (!expireLink(fallbackLinks[i])) return;
    }
}

let modelSpeakingGeneration = 0;

/** Switches between the "connected" and "model speaking" badges. */
function setModelSpeaking(speaking) {
    const isSpeaking = Boolean(speaking);
    const speakGen = ++modelSpeakingGeneration;
    const statusAtStart = appStatusGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        modelSpeakingGeneration === speakGen &&
        appStatusGeneration === statusAtStart &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    if (isSpeaking) {
        const connected = !AppUI.isHidden("connected");
        if (!isStillOwned()) return;
        if (connected) {
            setAppStatus("speaking");
        }
    } else {
        const speakingNow = !AppUI.isHidden("speaking");
        if (!isStillOwned()) return;
        if (speakingNow) {
            setAppStatus("connected");
        }
    }
}

let hearingUserGeneration = 0;

/**
 * Shows "hearing you" while the server's voice activity detection hears speech,
 * so the user can tell their microphone reaches the model even with input
 * transcription off. Not announced: it would talk over the user.
 */
function showHearingUser(hearing) {
    const isHearing = Boolean(hearing);
    const hearingGen = ++hearingUserGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        hearingUserGeneration === hearingGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    const el = AppUI.getElement("hearing");
    if (!el || !isStillOwned()) return;
    try {
        el.hidden = !isHearing;
    } catch (error) {
        if (!isStillOwned()) return;
        errorScriptQuietly("Failed to update hidden state for #hearing:", error);
    }
}

let mediaButtonsEnabledGeneration = 0;

function setMediaButtonsEnabled(enabled) {
    const isEnabled = Boolean(enabled);
    const buttonsGen = ++mediaButtonsEnabledGeneration;
    const sessionAtStart = endSessionCount;
    const connectAtStart = connectAttempt;
    const resumeAtStart = resumeAttempt;
    const isStillOwned = () =>
        mediaButtonsEnabledGeneration === buttonsGen &&
        endSessionCount === sessionAtStart &&
        connectAttempt === connectAtStart &&
        resumeAttempt === resumeAtStart;
    for (const id of ["micOffBtn", "cameraOffBtn", "screenBtn"]) {
        if (!isStillOwned()) return;
        try {
            const element = AppUI.getElement(id);
            if (!isStillOwned()) return;
            const querySelector = element ? element.querySelector : null;
            if (!isStillOwned()) return;
            const iconBtn = /** @type {FormControl | null} */ (
                element && typeof querySelector === "function"
                    ? querySelector.call(element, "md-filled-icon-button")
                    : null
            );
            if (!isStillOwned()) return;
            if (iconBtn) iconBtn.disabled = !isEnabled;
        } catch (error) {
            if (!isStillOwned()) return;
            errorScriptQuietly(`Failed to update media button ${id}:`, error);
        }
        if (!isStillOwned()) return;
    }
}

/**
 * Tears down media, timers, and pending function calls between sessions.
 * @param {GeminiLiveAPI | null | undefined} [api]
 */
function resetSessionResources(api) {
    const sessionAtReset = endSessionCount;
    const resumeAtReset = resumeAttempt;
    const isCurrentSession = () => endSessionCount === sessionAtReset && resumeAttempt === resumeAtReset;
    const hasApi = arguments.length > 0;
    runCleanupStep("abortPendingFunctionCalls", () => abortPendingFunctionCalls("disconnected"), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("stopAudioInput", () => (hasApi ? stopAudioInput(api) : stopAudioInput()), isCurrentSession);
    if (!isCurrentSession()) return;
    bumpAttempt("videoAttempt", "increment videoAttempt", isCurrentSession);
    if (!isCurrentSession()) return;
    writeAppStateWithFallback("videoOwner", null, "clear videoOwner", isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep(
        "liveVideoManager.stopWebcam",
        () => {
            const videoManager = AppState.liveVideoManager;
            if (!isCurrentSession() || !videoManager) return;
            const stopWebcam = videoManager.stopWebcam;
            if (isCurrentSession() && typeof stopWebcam === "function") {
                stopWebcam.call(videoManager);
            }
        },
        isCurrentSession
    );
    if (!isCurrentSession()) return;
    runCleanupStep(
        "liveScreenManager.stopCapture",
        () => {
            const screenManager = AppState.liveScreenManager;
            if (!isCurrentSession() || !screenManager) return;
            const stopCapture = screenManager.stopCapture;
            if (isCurrentSession() && typeof stopCapture === "function") {
                stopCapture.call(screenManager);
            }
        },
        isCurrentSession
    );
    if (!isCurrentSession()) return;
    runCleanupStep("showMicState", () => showMicState(false), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("showCameraState", () => showCameraState(false), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("setMediaButtonsEnabled", () => setMediaButtonsEnabled(false), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("stopConnectionTimer", () => stopConnectionTimer(), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep(
        "reset connection-age",
        () => setOwnedText(AppUI, "connection-age", "--", isCurrentSession),
        isCurrentSession
    );
    if (!isCurrentSession()) return;
    runCleanupStep(
        "hide turnBtnWrap",
        () => setOwnedHidden(AppUI, "turnBtnWrap", true, isCurrentSession),
        isCurrentSession
    );
    if (!isCurrentSession()) return;
    // stopAudioInput() already cancelled any pending turn start.
    userTurnStateGeneration++;
    writeAppStateWithFallback("userTurnActive", false, "clear userTurnActive", isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("setUserTurnActive", () => setUserTurnActive(false), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("closeTranscriptLine(input)", () => closeTranscriptLine("input"), isCurrentSession);
    if (!isCurrentSession()) return;
    runCleanupStep("closeTranscriptLine(output)", () => closeTranscriptLine("output"), isCurrentSession);
}

/** Tears down media and UI state when a session ends, for whatever reason. */
function endSession() {
    endSessionCount++;
    const sessionAtEnd = endSessionCount;
    const resumeAtEnd = resumeAttempt;
    const isCurrentEnd = () => endSessionCount === sessionAtEnd && resumeAttempt === resumeAtEnd;
    const api = /** @type {GeminiLiveAPI | null | undefined} */ (readProp(AppState, "geminiLiveApi"));
    if (!isCurrentEnd()) return;
    runCleanupStep(
        "geminiLiveApi.disconnect",
        () => {
            const disconnect = api?.disconnect;
            if (isCurrentEnd() && typeof disconnect === "function") {
                disconnect.call(api);
            }
        },
        isCurrentEnd
    );
    if (!isCurrentEnd()) return;
    runCleanupStep("resetSessionResources", () => resetSessionResources(api), isCurrentEnd);
    if (!isCurrentEnd()) return;
    runCleanupStep(
        "liveAudioOutputManager.close",
        () => {
            const audioOutput = AppState.liveAudioOutputManager;
            if (!isCurrentEnd() || !audioOutput) return;
            const close = audioOutput.close;
            if (isCurrentEnd() && typeof close === "function") {
                close.call(audioOutput);
            }
        },
        isCurrentEnd
    );
    if (!isCurrentEnd()) return;
    // The next Connect starts a new conversation unless the user pastes a
    // handle back in, so keep the last one where they can find it. Only a
    // handle the server sent this session counts: after a Connect that failed
    // or was cancelled, the field still holds what the user pasted.
    runCleanupStep(
        "post resumption handle",
        () => {
            if (!api) return;
            const rawHandle = api.latestResumptionHandle;
            if (!isCurrentEnd()) return;
            const handle = typeof rawHandle === "string" ? rawHandle : "";
            if (handle) {
                try {
                    runCleanupStep(
                        "announce resumption handle",
                        () =>
                            newSystemMessage(
                                `To resume this conversation later, enter this handle in Advanced Settings: ${handle}`
                            ),
                        isCurrentEnd
                    );
                    if (!isCurrentEnd()) return;
                    runCleanupStep(
                        "clear resumption handle input",
                        () => {
                            const handleInput = AppUI.getControl("handle");
                            if (isCurrentEnd() && handleInput) handleInput.value = "";
                        },
                        isCurrentEnd
                    );
                } finally {
                    if (isCurrentEnd()) {
                        api.latestResumptionHandle = ""; // Posted once.
                    }
                }
            }
        },
        isCurrentEnd
    );
    if (!isCurrentEnd()) return;
    // Before resetPlayer(), which discards the recorded video this saves.
    runCleanupStep("setAppStatus(disconnected)", () => setAppStatus("disconnected"), isCurrentEnd);
    if (!isCurrentEnd()) return;
    runCleanupStep(
        "liveVideoOutputManager.resetPlayer",
        () => {
            const videoOutput = AppState.liveVideoOutputManager;
            if (!isCurrentEnd() || !videoOutput) return;
            const resetPlayer = videoOutput.resetPlayer;
            if (isCurrentEnd() && typeof resetPlayer === "function") {
                resetPlayer.call(videoOutput);
            }
        },
        isCurrentEnd
    );
}

function connectBtnClick() {
    // Clean up any active session's timers, media, and pending tool calls so a
    // direct overlapping connectBtnClick() cannot leak them across sessions.
    endSessionCount++;
    const sessionAtConnect = endSessionCount;
    const attempt = ++connectAttempt;
    const resumeAtConnect = resumeAttempt;
    const isCurrentConnect = () => endSessionCount === sessionAtConnect && attempt === connectAttempt;
    const isCurrentConnectAttempt = () => isCurrentConnect() && resumeAttempt === resumeAtConnect;
    const reportConnectFailure = (/** @type {unknown} */ error) => {
        if (!isCurrentConnectAttempt()) return;
        const modalOpenAtStart = modalOpenAttemptCount;
        const dialogGenAtStart = showModalGeneration;
        errorScriptQuietly("Failed to start session:", error);
        if (!isCurrentConnectAttempt()) return;
        const message = `Could not start the session: ${errorReason(error)}`;
        if (!isCurrentConnectAttempt()) return;
        endSession();
        const isPostEndOwned = () =>
            endSessionCount === sessionAtConnect + 1 &&
            attempt === connectAttempt &&
            resumeAttempt === resumeAtConnect;
        if (!isPostEndOwned()) return;
        runCleanupStep("report connect error in chat", () => newErrorMessage(message), isPostEndOwned);
        if (
            !isPostEndOwned() ||
            modalOpenAttemptCount !== modalOpenAtStart ||
            showModalGeneration !== dialogGenAtStart
        ) {
            return;
        }
        AppUI.showModal(message);
    };

    try {
        resetSessionResources();
        if (!isCurrentConnectAttempt()) return;
        runCleanupStep(
            "liveAudioOutputManager.clear",
            () => {
                const audioOutput = AppState.liveAudioOutputManager;
                if (!isCurrentConnectAttempt()) return;
                const clear = audioOutput?.clear;
                if (isCurrentConnectAttempt() && typeof clear === "function") {
                    clear.call(audioOutput);
                }
            },
            isCurrentConnectAttempt
        );
        if (!isCurrentConnectAttempt()) return;
        runCleanupStep(
            "liveVideoOutputManager.resetPlayer",
            () => {
                const videoOutput = AppState.liveVideoOutputManager;
                if (!isCurrentConnectAttempt()) return;
                const resetPlayer = videoOutput?.resetPlayer;
                if (isCurrentConnectAttempt() && typeof resetPlayer === "function") {
                    resetPlayer.call(videoOutput);
                }
            },
            isCurrentConnectAttempt
        );
        if (!isCurrentConnectAttempt()) return;
        setAppStatus("connecting");
        if (!isCurrentConnectAttempt()) return;
        logScriptQuietly("Connecting...");
        if (!isCurrentConnectAttempt()) return;
        const api = AppState.geminiLiveApi;
        if (!isCurrentConnectAttempt()) return;
        const connect = api?.connect;
        if (!isCurrentConnectAttempt()) return;
        if (!api || typeof connect !== "function") {
            throw new Error("Live API client is unavailable");
        }
        releaseSavedVideoLinks();
        if (!isCurrentConnectAttempt()) return;
        // Runs inside the click, so the browser's autoplay policy allows audio.
        // Safari also needs play() on the video element during the click, or it
        // refuses to start the avatar's sound when the stream arrives later.
        runCleanupStep(
            "liveAudioOutputManager.resume",
            () => {
                const audioOutput = AppState.liveAudioOutputManager;
                if (!isCurrentConnectAttempt()) return;
                const resume = audioOutput?.resume;
                if (isCurrentConnectAttempt() && typeof resume === "function") {
                    resume.call(audioOutput);
                }
            },
            isCurrentConnectAttempt
        );
        if (!isCurrentConnectAttempt()) return;
        const avatarVideo = getAvatarVideoElement(isCurrentConnectAttempt);
        if (!isCurrentConnectAttempt()) return;
        if (avatarVideo) {
            // No source yet; this only unlocks autoplay.
            try {
                avatarVideo.muted = false;
                if (!isCurrentConnectAttempt()) return;
                const play = avatarVideo.play;
                if (isCurrentConnectAttempt() && typeof play === "function") {
                    const result = /** @type {unknown} */ (play.call(avatarVideo));
                    attachOwnedRejectionHandler(result, isCurrentConnectAttempt);
                }
            } catch {
                // Autoplay unlock is best effort; proceed with connecting.
            }
            if (!isCurrentConnectAttempt()) return;
        }
        usageDisplayGeneration++;
        setOwnedText(AppUI, "usage-tokens", "--", isCurrentConnectAttempt);
        if (!isCurrentConnectAttempt()) return;
        setOwnedText(AppUI, "response-latency", "--", isCurrentConnectAttempt);
        if (!isCurrentConnectAttempt()) return;
        setOwnedText(AppUI, "server-session-id", "--", isCurrentConnectAttempt);
        if (!isCurrentConnectAttempt()) return;
        resetLatencyTurn();
        if (!isCurrentConnectAttempt()) return;

        handleModelChange();
        if (!isCurrentConnectAttempt()) return;

        let transportMode = normalizeTransportMode(AppUI.getValue("transportMode", "webrtc"));
        if (!isCurrentConnectAttempt()) return;
        const envApiHost = AppUI.getValue("envApiHost");
        if (!isCurrentConnectAttempt()) return;
        if (isWebSocketOnlyEnvironment(envApiHost) && transportMode === "webrtc") {
            transportMode = "websocket";
            const transportSelect = AppUI.getControl("transportMode");
            if (!isCurrentConnectAttempt()) return;
            if (transportSelect) {
                try {
                    transportSelect.value = "websocket";
                } catch (error) {
                    if (!isCurrentConnectAttempt()) return;
                    errorScriptQuietly("Failed to update transport mode control:", error);
                }
                if (!isCurrentConnectAttempt()) return;
            }
        }
        /**
         * @param {string} methodName
         * @param {...unknown} args
         * @returns {boolean}
         */
        const callApiSetter = (methodName, ...args) => {
            const setter = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (api))[methodName];
            if (!isCurrentConnectAttempt()) return false;
            if (typeof setter !== "function") {
                throw new TypeError(`api.${methodName} is not a function`);
            }
            setter.call(api, ...args);
            return isCurrentConnectAttempt();
        };
        if (!callApiSetter("setTransportMode", transportMode)) return;
        setOwnedText(
            AppUI,
            "active-transport",
            transportMode === "webrtc" ? "WebRTC" : "WebSocket",
            isCurrentConnectAttempt
        );
        if (!isCurrentConnectAttempt()) return;
        setOwnedText(
            AppUI,
            "webrtc-state",
            transportMode === "webrtc" ? "negotiating" : "n/a",
            isCurrentConnectAttempt
        );
        if (!isCurrentConnectAttempt()) return;

        const videoOutput = AppState.liveVideoOutputManager;
        if (!isCurrentConnectAttempt()) return;
        if (videoOutput) {
            const recordingEnabled = AppUI.getChecked("saveAvatarVideo");
            if (!isCurrentConnectAttempt()) return;
            videoOutput.recordingEnabled = recordingEnabled;
            if (!isCurrentConnectAttempt()) return;
            if (transportMode === "websocket") {
                const initMediaSource = videoOutput.initMediaSource;
                if (isCurrentConnectAttempt() && typeof initMediaSource === "function") {
                    initMediaSource.call(videoOutput);
                }
                if (!isCurrentConnectAttempt()) return;
            }
        }

        const responseModality = getSelectedResponseModality(isCurrentConnectAttempt);
        if (!isCurrentConnectAttempt()) return;
        api.responseModalities = [responseModality];
        if (!isCurrentConnectAttempt()) return;
        const systemInstructions = AppUI.getValue("systemInstructions");
        if (!isCurrentConnectAttempt()) return;
        api.systemInstructions = systemInstructions;
        if (!isCurrentConnectAttempt()) return;

        const liveApiModel = AppUI.getValue("liveApiModel");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setModel", liveApiModel)) return;
        const inputTranscript = AppUI.getChecked("inputTranscript");
        if (!isCurrentConnectAttempt()) return;
        const outputTranscript = AppUI.getChecked("outputTranscript");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setTranscript", inputTranscript, outputTranscript)) return;
        const resumptionChecked = AppUI.getChecked("resumption");
        if (!isCurrentConnectAttempt()) return;
        const handleValue = AppUI.getValue("handle");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setResumption", resumptionChecked, handleValue)) return;
        const audioBitrate = AppUI.getValue("audioBitrate");
        if (!isCurrentConnectAttempt()) return;
        const videoBitrate = AppUI.getValue("videoBitrate");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setBitrates", audioBitrate, videoBitrate)) return;
        const voiceName = AppUI.getValue("voiceName");
        if (!isCurrentConnectAttempt()) return;
        const voiceLocale = AppUI.getValue("voiceLocale");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setVoice", voiceName, voiceLocale)) return;
        const disableInterruption = AppUI.getChecked("disableInterruption");
        if (!isCurrentConnectAttempt()) return;
        const disableDetection = AppUI.getChecked("disableDetection");
        if (!isCurrentConnectAttempt()) return;
        const startSensitivity = AppUI.getValue("startSensitivity");
        if (!isCurrentConnectAttempt()) return;
        const endSensitivity = AppUI.getValue("endSensitivity");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setVad", disableInterruption, disableDetection, startSensitivity, endSensitivity)) return;
        const customVoiceBase64 = readAppStateWithFallback("customVoiceBase64", "");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setCustomVoice", customVoiceBase64)) return;
        const rawCustomAvatar = readAppStateWithFallback("customAvatar", { image: "", mimeType: "image/png" });
        if (!isCurrentConnectAttempt()) return;
        const customAvatar = isNonArrayObject(rawCustomAvatar) ? rawCustomAvatar : null;
        const avatarImage = customAvatar ? readProp(customAvatar, "image", "") : "";
        if (!isCurrentConnectAttempt()) return;
        const avatarMimeType = customAvatar ? readProp(customAvatar, "mimeType", "image/png") : "image/png";
        if (!isCurrentConnectAttempt()) return;
        if (
            !callApiSetter(
                "setCustomizedAvatar",
                typeof avatarImage === "string" ? avatarImage : "",
                typeof avatarMimeType === "string" ? avatarMimeType : "image/png"
            )
        ) {
            return;
        }
        const functionCallDefinition = readAppStateWithFallback("functionCallDefinition", null);
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setFunctionCall", functionCallDefinition)) return;
        const toolBehavior = AppUI.getValue("toolBehavior", "BLOCKING");
        if (!isCurrentConnectAttempt()) return;
        api.toolBehavior = toolBehavior;
        if (!isCurrentConnectAttempt()) return;
        const fcScheduling = AppUI.getValue("fcScheduling", "WHEN_IDLE");
        if (!isCurrentConnectAttempt()) return;
        api.fcScheduling = fcScheduling;
        if (!isCurrentConnectAttempt()) return;
        const proactiveVideo = AppUI.getChecked("proactiveVideo");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setProactiveVideo", proactiveVideo)) return;
        const enableS2ST = AppUI.getChecked("enableS2ST");
        if (!isCurrentConnectAttempt()) return;
        const s2stTargetLanguage = AppUI.getValue("s2stTargetLanguage");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setS2ST", enableS2ST, s2stTargetLanguage)) return;
        // The backend normalizes the location for the host; use the same value in
        // the model URI.
        const rawLocation = AppUI.getValue("location");
        if (!isCurrentConnectAttempt()) return;
        const normalizedLocation = rawLocation.trim().toLowerCase();
        const locationInput = AppUI.getControl("location");
        if (!isCurrentConnectAttempt()) return;
        if (locationInput) {
            try {
                const currentLocationValue = locationInput.value;
                if (!isCurrentConnectAttempt()) return;
                if (typeof currentLocationValue === "string") {
                    locationInput.value = normalizedLocation;
                }
            } catch (error) {
                if (isCurrentConnectAttempt()) {
                    errorScriptQuietly("Failed to normalize location input:", error);
                }
            }
            if (!isCurrentConnectAttempt()) return;
        }
        if (!callApiSetter("setLocation", normalizedLocation)) return;
        const apiHost = AppUI.getValue("envApiHost");
        if (!isCurrentConnectAttempt()) return;
        if (!callApiSetter("setApiHost", apiHost)) return;
        const googleSearchEnabled = AppUI.getChecked("enableGoogleSearch");
        if (!isCurrentConnectAttempt()) return;
        api.googleSearchEnabled = googleSearchEnabled;
        if (!isCurrentConnectAttempt()) return;

        api.onConnectionStarted = () => {
            if (!isCurrentConnect()) return;
            const resumeAtStart = resumeAttempt;
            const isCallbackOwned = () => isCurrentConnect() && resumeAttempt === resumeAtStart;
            setMediaButtonsEnabled(true);
            if (!isCallbackOwned()) return;
            const hideTurnBtn = !readProp(api, "disableDetection");
            if (!isCallbackOwned()) return;
            setOwnedHidden(AppUI, "turnBtnWrap", hideTurnBtn, isCallbackOwned);
            if (!isCallbackOwned()) return;
            setAppStatus("connected");
        };
        if (!isCurrentConnectAttempt()) return;
        const connectResult = /** @type {unknown} */ (connect.call(api));
        attachOwnedRejectionHandler(connectResult, isCurrentConnectAttempt, (error) => {
            if (isCurrentConnectAttempt()) {
                reportConnectFailure(error);
            }
        });
    } catch (error) {
        if (isCurrentConnectAttempt()) {
            reportConnectFailure(error);
        }
    }
}

function disconnectBtnClick() {
    // Branded voices and function declarations stay for the next connection;
    // their own controls remove them.
    endSession();
}

// --- Branded Voice / Reference Voice Modal Operations ---
// The page behind the branded-voice dialog; inert while it's open, so Tab
// and screen readers stay in the dialog.
const MODAL_BACKGROUND_IDS = ["appHeader", "appContainer"];

function isModalOpen() {
    const modal = AppUI.getElement("brandedVoiceModal");
    if (!modal) return false;
    try {
        const style = modal.style;
        return Boolean(style && style.display === "flex");
    } catch {
        return false;
    }
}

/**
 * @param {{ focus?: unknown } | null | undefined} element
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function focusElement(element, isStillOwned = null) {
    if (!element) return;
    if (typeof isStillOwned === "function" && !isScriptLogOwned(isStillOwned)) return;
    try {
        const focus = element.focus;
        if (typeof isStillOwned === "function" && !isScriptLogOwned(isStillOwned)) return;
        if (typeof focus === "function") focus.call(element);
    } catch (error) {
        if (isScriptLogOwned(isStillOwned)) {
            errorScriptQuietly("Failed to focus element:", error);
        }
    }
}

/**
 * Reads a MediaRecorder's stream without letting a throwing getter abort cleanup.
 * @param {MediaRecorder | null | undefined} recorder
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {MediaStream | null}
 */
function recorderStream(recorder, isStillOwned = null) {
    if (!recorder) return null;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const stopCountAtStart = recordingStopCount;
    try {
        return recorder.stream || null;
    } catch (error) {
        const isDefaultOwned =
            recordingTakeToken === takeTokenAtStart &&
            recordingAbandonCount === abandonCountAtStart &&
            recordingStopCount === stopCountAtStart;
        if (isScriptLogOwned(isStillOwned) && isDefaultOwned) {
            errorScriptQuietly("Error reading voice recording stream:", error);
        }
        return null;
    }
}

/**
 * Reads a MediaRecorder's MIME type without letting a throwing getter or
 * non-string value abort recording processing.
 * @param {MediaRecorder | null | undefined} recorder
 * @param {(() => boolean) | null} [isStillOwned=null]
 * @returns {string}
 */
function recorderMimeType(recorder, isStillOwned = null) {
    if (!recorder) return "";
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const stopCountAtStart = recordingStopCount;
    try {
        const mimeType = recorder.mimeType;
        return typeof mimeType === "string" ? mimeType : "";
    } catch (error) {
        const isDefaultOwned =
            recordingTakeToken === takeTokenAtStart &&
            recordingAbandonCount === abandonCountAtStart &&
            recordingStopCount === stopCountAtStart;
        if (isScriptLogOwned(isStillOwned) && isDefaultOwned) {
            errorScriptQuietly("Error reading voice recording MIME type:", error);
        }
        return "";
    }
}

// Monotonic token advanced whenever handleRecordClick() begins claiming
// AppState.mediaRecorder / cleanupRecording / cancelRecording for a take, so an
// older take's cleanup never clears unreadable slots owned by a newer take.
let recordingTakeToken = 0;
// Monotonic counter advanced whenever abandonActiveRecording() runs, so
// handleRecordClick() detects synchronous cancellation even if AppState is
// frozen or recordingAttempt cannot be updated.
let recordingAbandonCount = 0;
// Monotonic counter advanced whenever stopRecording() transitions a take, so
// handleRecordClick() detects a synchronous stopRecording() during setup.
let recordingStopCount = 0;
// Recorders currently inside a stop() call (via abandonActiveRecording(),
// handleRecordClick()'s cancel(), or stopRecording()), preventing duplicate
// stop() calls or unbounded recursion if a custom recorder.stop() re-enters.
/** @type {WeakSet<object>} */
const stoppingRecorders = new WeakSet();
// Per-recorder onstop counter incremented by handleRecordClick()'s onstop
// handler, so stopRecording() can distinguish a synchronous onstop on an
// inactive mock recorder from a stop() that merely bumped recordButtonUiGeneration
// without cleaning up the take.
/** @type {WeakMap<object, number>} */
const recorderOnstopCounts = new WeakMap();
// Maps each handleRecordClick() cancel hook to its underlying cancelTake(isCallerOwned)
// function, so abandonActiveRecording() can propagate caller ownership without
// passing unexpected arguments to custom AppState.cancelRecording overrides.
/** @type {WeakMap<() => void, (isCallerOwned?: () => boolean) => void>} */
const recordingCancelTakeFns = new WeakMap();
// Tracks the latest recordingAbandonCount that invoked each cancel callback and
// callbacks currently on the call stack, preventing duplicate calls or infinite
// recursion when AppState.cancelRecording setters/frozen AppState re-enter.
/** @type {WeakMap<() => void, number>} */
const cancelLastInvokedAbandonCounts = new WeakMap();
/** @type {WeakSet<() => void>} */
const runningCancelCallbacks = new WeakSet();

/**
 * Runs the active take's cleanup hook (stopping its stream, clearing its limit
 * timer, and clearing AppState references), falling back to stopping the
 * recorder's stream directly if no hook is installed or the hook throws.
 * @param {MediaRecorder | null | undefined} recorder
 * @param {(() => void) | null | undefined} [cleanupHook]
 * @param {{
 *   isSameTake?: () => boolean,
 *   cleanupAlreadyCleared?: boolean,
 *   cleanupUnreadable?: boolean,
 *   recorderWasEmpty?: boolean,
 *   cancelAlreadyCleared?: boolean,
 *   hasExpectedCancel?: boolean,
 *   expectedCancel?: (() => void) | null,
 * }=} [options]
 */
function cleanupActiveRecording(recorder, cleanupHook, options) {
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const stopCountAtStart = recordingStopCount;
    const isSameTake =
        options && typeof options.isSameTake === "function"
            ? options.isSameTake
            : () =>
                  recordingTakeToken === takeTokenAtStart &&
                  recordingAbandonCount === abandonCountAtStart &&
                  recordingStopCount === stopCountAtStart;
    const hasExplicitCleanup = arguments.length >= 2;
    const cleanupRead = hasExplicitCleanup
        ? { ok: true, value: cleanupHook }
        : tryReadProp(AppState, "cleanupRecording");
    const cleanup = /** @type {(() => void) | null | undefined} */ (cleanupRead.value);
    if (!options?.cleanupAlreadyCleared) {
        if (typeof cleanup === "function") {
            clearOwnedAppStateField("cleanupRecording", cleanup, isSameTake);
        } else if ((!cleanupRead.ok || options?.cleanupUnreadable) && isSameTake()) {
            runCleanupStep(
                "clear cleanupRecording",
                () => {
                    AppState.cleanupRecording = null;
                },
                isSameTake
            );
        } else if (cleanup !== null && cleanup !== undefined) {
            clearOwnedAppStateField("cleanupRecording", /** @type {(() => void) | null} */ (cleanup), isSameTake);
        }
    }
    let cleaned = false;
    if (typeof cleanup === "function") {
        try {
            cleanup();
            cleaned = true;
        } catch (error) {
            if (isSameTake()) {
                errorScriptQuietly("Failed to clean up voice recording:", error);
            }
        }
    }
    if (!cleaned) {
        runCleanupStep(
            "stop voice recording stream",
            () => stopStreamTracks(recorderStream(recorder, isSameTake), "voice recording", isSameTake),
            isSameTake
        );
    }
    let recorderReplaced = false;
    if (!recorder) {
        if (!isSameTake()) {
            recorderReplaced = true;
        } else if (options?.recorderWasEmpty) {
            const currentRecorderRead = tryReadProp(AppState, "mediaRecorder");
            if (!isSameTake() || (currentRecorderRead.ok && currentRecorderRead.value != null)) {
                recorderReplaced = true;
            }
        } else {
            runCleanupStep(
                "clear mediaRecorder",
                () => {
                    AppState.mediaRecorder = null;
                },
                isSameTake
            );
        }
    } else if (!isSameTake()) {
        recorderReplaced = true;
    } else {
        const currentRecorderRead = tryReadProp(AppState, "mediaRecorder");
        if (currentRecorderRead.ok && currentRecorderRead.value != null && currentRecorderRead.value !== recorder) {
            recorderReplaced = true;
        } else if (!isSameTake()) {
            recorderReplaced = true;
        } else if ((currentRecorderRead.ok && currentRecorderRead.value === recorder) || !currentRecorderRead.ok) {
            runCleanupStep(
                "clear mediaRecorder",
                () => {
                    AppState.mediaRecorder = null;
                },
                isSameTake
            );
        }
    }
    if (!options?.cancelAlreadyCleared && isSameTake() && !recorderReplaced) {
        if (options?.hasExpectedCancel) {
            clearOwnedAppStateField("cancelRecording", options.expectedCancel ?? null, isSameTake);
        } else {
            runCleanupStep(
                "clear cancelRecording",
                () => {
                    AppState.cancelRecording = null;
                },
                isSameTake
            );
        }
    }
}

/** Abandons any voice recording in progress or still waiting for the microphone. */
function abandonActiveRecording() {
    recordingAbandonCount += 1;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const stopCountAtStart = recordingStopCount;
    const hasScalarOwnership = () =>
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart &&
        recordingStopCount === stopCountAtStart;
    const bumped = bumpAttempt("recordingAttempt", "bump recordingAttempt", hasScalarOwnership);
    if (!hasScalarOwnership() || AppStateAttemptCounts.recordingAttempt !== bumped.count) return;
    const attemptReadAtStart = bumped.attempt === undefined ? tryReadProp(AppState, "recordingAttempt") : null;
    const isSameTake = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("recordingAttempt", bumped) &&
        (!attemptReadAtStart ||
            !attemptReadAtStart.ok ||
            isSameAttemptValue(
                readProp(AppState, "recordingAttempt", attemptReadAtStart.value),
                attemptReadAtStart.value
            )) &&
        hasScalarOwnership();
    if (!isSameTake()) return;
    writeAppStateWithFallback("isRecording", false, "clear isRecording", isSameTake);
    if (!isSameTake()) return;
    const cancel = /** @type {(() => void) | null | undefined} */ (readProp(AppState, "cancelRecording"));
    if (!isSameTake()) return;
    runCleanupStep(
        "clear cancelRecording",
        () => {
            AppState.cancelRecording = null;
        },
        isSameTake
    );
    if (typeof cancel === "function") {
        /** @type {{ ok: boolean, value: unknown }} */
        let recorderReadBeforeCancel = { ok: true, value: undefined };
        /** @type {{ ok: boolean, value: unknown }} */
        let cleanupReadBeforeCancel = { ok: true, value: undefined };
        let hasRecorderRead = false;
        let hasCleanupRead = false;
        if (isSameTake()) {
            const readRecorder = tryReadProp(AppState, "mediaRecorder");
            if (isSameTake()) {
                recorderReadBeforeCancel = readRecorder;
                hasRecorderRead = true;
                const readCleanup = tryReadProp(AppState, "cleanupRecording");
                if (isSameTake()) {
                    cleanupReadBeforeCancel = readCleanup;
                    hasCleanupRead = true;
                }
            }
        }
        const alreadyInvokedByNestedAbandon =
            recordingAbandonCount !== abandonCountAtStart &&
            (cancelLastInvokedAbandonCounts.get(cancel) || 0) > abandonCountAtStart;
        if (!alreadyInvokedByNestedAbandon && !runningCancelCallbacks.has(cancel)) {
            cancelLastInvokedAbandonCounts.set(cancel, recordingAbandonCount);
            runningCancelCallbacks.add(cancel);
            try {
                const cancelTakeFn = recordingCancelTakeFns.get(cancel);
                if (cancelTakeFn) {
                    cancelTakeFn(isSameTake);
                } else {
                    cancel();
                }
            } catch (error) {
                if (isSameTake()) {
                    errorScriptQuietly("Failed to cancel voice recording:", error);
                }
                const sameTakeAfterLog = isSameTake();
                const recorder = /** @type {MediaRecorder | null | undefined} */ (recorderReadBeforeCancel.value);
                const cleanup = /** @type {(() => void) | null | undefined} */ (cleanupReadBeforeCancel.value);
                if (
                    sameTakeAfterLog ||
                    (hasRecorderRead && recorder != null) ||
                    (hasCleanupRead && typeof cleanup === "function")
                ) {
                    cleanupActiveRecording(recorder, cleanup, {
                        isSameTake: sameTakeAfterLog ? isSameTake : () => false,
                        cleanupUnreadable: hasCleanupRead && !cleanupReadBeforeCancel.ok,
                        recorderWasEmpty: hasRecorderRead && recorderReadBeforeCancel.ok && recorder == null,
                        cancelAlreadyCleared: true,
                    });
                }
            } finally {
                runningCancelCallbacks.delete(cancel);
            }
        }
    } else {
        if (!isSameTake()) return;
        const recorderRead = tryReadProp(AppState, "mediaRecorder");
        if (!isSameTake()) return;
        const recorder = /** @type {MediaRecorder | null | undefined} */ (recorderRead.value);
        const cleanupRead = tryReadProp(AppState, "cleanupRecording");
        if (!isSameTake()) {
            if (recorder != null) {
                cleanupActiveRecording(recorder, null, {
                    isSameTake: () => false,
                    cleanupAlreadyCleared: true,
                    cancelAlreadyCleared: true,
                });
            }
            return;
        }
        const cleanup = /** @type {(() => void) | null | undefined} */ (cleanupRead.value);
        const cleanupAlreadyCleared = !cleanupRead.ok || cleanup != null;
        if (cleanupAlreadyCleared) {
            runCleanupStep(
                "clear cleanupRecording",
                () => {
                    AppState.cleanupRecording = null;
                },
                isSameTake
            );
        }
        if (recorder && isSameTake()) {
            const recorderObj =
                typeof recorder === "object" || typeof recorder === "function" ? /** @type {object} */ (recorder) : null;
            if (!recorderObj || !stoppingRecorders.has(recorderObj)) {
                if (recorderObj) {
                    stoppingRecorders.add(recorderObj);
                }
                try {
                    const stop = recorder.stop;
                    if (isSameTake() && typeof stop === "function") {
                        stop.call(recorder);
                    }
                } catch (error) {
                    if (isSameTake()) {
                        errorScriptQuietly("Could not stop voice recording during cancel:", error);
                    }
                } finally {
                    if (recorderObj) {
                        stoppingRecorders.delete(recorderObj);
                    }
                }
            }
        }
        if (!recorderRead.ok || recorder != null || !cleanupRead.ok || cleanup != null) {
            cleanupActiveRecording(recorder, cleanup, {
                isSameTake: isSameTake() ? isSameTake : () => false,
                cleanupAlreadyCleared,
                recorderWasEmpty: recorderRead.ok && recorder == null,
                cancelAlreadyCleared: true,
            });
        }
    }
}

// Incremented each time setModalOpen() begins an open or close transition, so
// closeModal() can detect re-entrant modal transitions (such as opener.focus()
// calling openModal()) without re-reading modal.style.display.
let modalStateChangeCount = 0;
let modalOpenAttemptCount = 0;

/**
 * @param {boolean} open
 * @returns {boolean} True when a modal open or close transition ran.
 */
function setModalOpen(open) {
    const modalGenAtStart = modalStateChangeCount;
    const modal = AppUI.getElement("brandedVoiceModal");
    if (!modal || modalStateChangeCount !== modalGenAtStart) return false;
    let style;
    try {
        style = modal.style;
    } catch (error) {
        if (modalStateChangeCount === modalGenAtStart) {
            errorScriptQuietly("Failed to read modal style:", error);
        }
        return false;
    }
    if (!style || modalStateChangeCount !== modalGenAtStart) return false;
    let currentlyOpen = false;
    try {
        currentlyOpen = style.display === "flex";
    } catch {
        // Treat unreadable display as closed, matching isModalOpen().
    }
    if (modalStateChangeCount !== modalGenAtStart || open === currentlyOpen) return false;
    const myGen = ++modalStateChangeCount;
    const isCurrentModalState = () => modalStateChangeCount === myGen;
    if (open) {
        try {
            style.display = "flex";
        } catch (error) {
            if (isCurrentModalState()) {
                errorScriptQuietly("Failed to update modal display:", error);
            }
            return false;
        }
        if (!isCurrentModalState()) return false;
        try {
            if (style.display !== "flex") return false;
        } catch (error) {
            if (isCurrentModalState()) {
                errorScriptQuietly("Failed to verify modal display:", error);
            }
            return false;
        }
        if (!isCurrentModalState()) return false;
        /** @type {HTMLElement | null} */
        let opener = null;
        try {
            const doc = globalThis.document;
            if (!isCurrentModalState()) return false;
            opener = /** @type {HTMLElement | null} */ ((doc && doc.activeElement) || null);
        } catch {
            opener = null;
        }
        if (!isCurrentModalState()) return false;
        runCleanupStep(
            "save modalOpener",
            () => {
                AppState.modalOpener = opener;
            },
            isCurrentModalState
        );
        if (!isCurrentModalState()) return false;
    } else {
        try {
            style.display = "none";
        } catch (error) {
            if (!isCurrentModalState()) return false;
            errorScriptQuietly("Failed to update modal display:", error);
        }
        if (!isCurrentModalState()) return false;
    }
    for (const id of MODAL_BACKGROUND_IDS) {
        if (!isCurrentModalState()) return false;
        const element = AppUI.getElement(id);
        if (!isCurrentModalState()) return false;
        if (!element) continue;
        try {
            element.inert = open;
        } catch (error) {
            if (!isCurrentModalState()) return false;
            errorScriptQuietly(`Failed to update inert state for "${id}":`, error);
        }
        if (!isCurrentModalState()) return false;
    }
    if (!open) {
        const opener = /** @type {{ focus?: unknown } | null | undefined} */ (readProp(AppState, "modalOpener"));
        if (!isCurrentModalState()) return false;
        if (opener) {
            runCleanupStep(
                "clear modalOpener",
                () => {
                    AppState.modalOpener = null;
                },
                isCurrentModalState
            );
            if (!isCurrentModalState()) return false;
            focusElement(opener, isCurrentModalState);
            if (!isCurrentModalState()) return false;
        }
    }
    return true;
}

function openModal() {
    const openAttempt = ++modalOpenAttemptCount;
    const modalGenAtStart = modalStateChangeCount;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountBeforeAbandon = recordingAbandonCount;
    const expectedAttemptCount = AppStateAttemptCounts.recordingAttempt + 1;
    abandonActiveRecording();
    const abandonCountAtStart = abandonCountBeforeAbandon + 1;
    const recordingRecord =
        AppStateAttemptLastBumped.recordingAttempt &&
        AppStateAttemptLastBumped.recordingAttempt.count === expectedAttemptCount
            ? AppStateAttemptLastBumped.recordingAttempt
            : { count: expectedAttemptCount, attempt: undefined };
    const isStillBeforeOpen = () =>
        modalOpenAttemptCount === openAttempt &&
        modalStateChangeCount === modalGenAtStart &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart;
    if (
        !isStillBeforeOpen() ||
        isAttemptRecordSuperseded("recordingAttempt", recordingRecord) ||
        !isStillBeforeOpen()
    ) {
        return;
    }
    const transitioned = setModalOpen(true);
    const expectedModalGen = transitioned ? modalGenAtStart + 1 : modalGenAtStart;
    const isStillCurrentOpen = () =>
        modalOpenAttemptCount === openAttempt &&
        modalStateChangeCount === expectedModalGen &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart &&
        !isAttemptRecordSuperseded("recordingAttempt", recordingRecord) &&
        modalOpenAttemptCount === openAttempt &&
        modalStateChangeCount === expectedModalGen &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart;
    if (!isStillCurrentOpen()) return;

    const nameInput = AppUI.getControl("newVoiceName");
    if (!isStillCurrentOpen()) return;
    if (nameInput) {
        try {
            nameInput.value = "";
        } catch (error) {
            if (!isStillCurrentOpen()) return;
            errorScriptQuietly("Failed to clear voice name input:", error);
        }
        if (!isStillCurrentOpen()) return;
        const modalOpen = isModalOpen();
        if (!isStillCurrentOpen()) return;
        if (modalOpen) {
            focusElement(nameInput, isStillCurrentOpen);
            if (!isStillCurrentOpen()) return;
        }
    }

    resetRecordButton();
}

let recordButtonUiGeneration = 0;

/** Shows the Record button ready for a new take. */
function resetRecordButton() {
    const uiGen = ++recordButtonUiGeneration;
    const modalGenAtStart = modalStateChangeCount;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const recordingRecord = snapshotAttempt("recordingAttempt");
    const hasScalarOwnership = () =>
        recordButtonUiGeneration === uiGen &&
        modalStateChangeCount === modalGenAtStart &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart;
    const isStillOwned = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("recordingAttempt", recordingRecord) &&
        hasScalarOwnership();
    if (!isStillOwned()) return;
    runCleanupStep(
        "enable recordButton",
        () => setOwnedDisabled(AppUI, "recordButton", false, isStillOwned),
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "reset recordButton label",
        () => AppUI.setButtonWithIcon("recordButton", "mic", "Record reference voice", isStillOwned),
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep("clear recordStatus", () => setOwnedText(AppUI, "recordStatus", "", isStillOwned), isStillOwned);
    if (!isStillOwned()) return;
    runCleanupStep(
        "hide processingSpinner",
        () => setOwnedHidden(AppUI, "processingSpinner", true, isStillOwned),
        isStillOwned
    );
}

function closeModal() {
    const modalGenAtStart = modalStateChangeCount;
    const modalOpenAtStart = modalOpenAttemptCount;
    const dialogGenAtStart = showModalGeneration;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const recordingRecord = snapshotAttempt("recordingAttempt");
    const isStillBeforeClose = () =>
        modalStateChangeCount === modalGenAtStart &&
        modalOpenAttemptCount === modalOpenAtStart &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart;
    if (
        !isStillBeforeClose() ||
        isAttemptRecordSuperseded("recordingAttempt", recordingRecord) ||
        !isStillBeforeClose()
    ) {
        return false;
    }
    const transitioned = setModalOpen(false);
    const expectedModalGen = transitioned ? modalGenAtStart + 1 : modalGenAtStart;
    const isStillAfterClose = () =>
        modalStateChangeCount === expectedModalGen &&
        modalOpenAttemptCount === modalOpenAtStart &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart;
    if (
        !isStillAfterClose() ||
        isAttemptRecordSuperseded("recordingAttempt", recordingRecord) ||
        !isStillAfterClose()
    ) {
        return false;
    }
    // Closing the dialog abandons a recording in progress, or one still
    // waiting for the microphone.
    abandonActiveRecording();
    const expectedAttemptCount = recordingRecord.count + 1;
    const expectedRecord =
        AppStateAttemptLastBumped.recordingAttempt &&
        AppStateAttemptLastBumped.recordingAttempt.count === expectedAttemptCount
            ? AppStateAttemptLastBumped.recordingAttempt
            : { count: expectedAttemptCount, attempt: undefined };
    const hasPostAbandonScalars = () =>
        modalStateChangeCount === expectedModalGen &&
        modalOpenAttemptCount === modalOpenAtStart &&
        showModalGeneration === dialogGenAtStart &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart + 1;
    return (
        hasPostAbandonScalars() &&
        !isAttemptRecordSuperseded("recordingAttempt", expectedRecord) &&
        hasPostAbandonScalars()
    );
}

async function handleRecordClick() {
    const modalOpenAtStart = modalOpenAttemptCount;
    const dialogGenAtStart = showModalGeneration;
    const modalStateAtStart = modalStateChangeCount;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountBeforeClick = recordingAbandonCount;
    const stopCountBeforeClick = recordingStopCount;
    const recordingRecord = snapshotAttempt("recordingAttempt");
    const hasSameRecordingScalars = () =>
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountBeforeClick &&
        recordingStopCount === stopCountBeforeClick;
    const isSameRecordingState = () =>
        hasSameRecordingScalars() &&
        !isAttemptRecordSuperseded("recordingAttempt", recordingRecord) &&
        hasSameRecordingScalars();
    const isModalUnchanged = () =>
        modalOpenAttemptCount === modalOpenAtStart &&
        showModalGeneration === dialogGenAtStart &&
        modalStateChangeCount === modalStateAtStart;
    if (
        !isSameRecordingState() ||
        modalOpenAttemptCount !== modalOpenAtStart ||
        modalStateChangeCount !== modalStateAtStart
    ) {
        return;
    }
    if (readAppStateWithFallback("isRecording", false)) {
        if (!isSameRecordingState()) return;
        // The take is saved under the name it started with, so Stop works
        // even if the name box has since been cleared.
        const startTime = readProp(AppState, "recordingStartTime");
        if (!isSameRecordingState()) return;
        const duration = typeof startTime === "number" ? (readPerformanceNow() - startTime) / 1000 : NaN;
        if (!isSameRecordingState()) return;
        if (!Number.isFinite(duration) || duration < 10) {
            if (isModalUnchanged()) {
                AppUI.showModal(
                    "A recording of at least 10 seconds is required to ensure reference voice quality."
                );
            }
            return;
        }

        stopRecording();
    } else {
        if (!isSameRecordingState()) return;
        const nameInput = AppUI.getControl("newVoiceName");
        if (!isSameRecordingState()) return;
        const voiceName = AppUI.getValue("newVoiceName").trim();
        if (!isSameRecordingState()) return;
        if (voiceName === "") {
            if (isModalUnchanged()) {
                AppUI.showModal("Please enter a name for the reference voice.");
                const isFocusOwned = () =>
                    isSameRecordingState() &&
                    modalOpenAttemptCount === modalOpenAtStart &&
                    modalStateChangeCount === modalStateAtStart &&
                    showModalGeneration === dialogGenAtStart + 1;
                if (isFocusOwned()) {
                    focusElement(nameInput, isFocusOwned);
                }
            }
            return;
        }

        /** @type {MediaStream | null} */
        let stream = null;
        /** @type {MediaRecorder | null} */
        let recorder = null;
        /** @type {number | null} */
        let limitTimer = null;
        let limitTimerFired = false;
        let limitTimerSuperseded = false;
        /** @type {((isCallerOwned?: () => boolean) => void) | null} */
        let cancelTake = null;
        /** @type {(() => void) | null} */
        let cancel = null;
        /** @type {((isCleanupOwned?: () => boolean) => void) | null} */
        let cleanupTake = null;
        /** @type {(() => void) | null} */
        let cleanupTakeHook = null;
        let takeToken = 0;
        let mediaRecorderAttempted = false;
        let cleanupRecordingAttempted = false;
        let cancelRecordingAttempted = false;
        let cancelled = false;
        let cleanedUp = false;
        let onstopHandled = false;
        let onstopShownProcessing = false;
        let recorderStarted = false;
        const modalWasOpen = isModalOpen();
        const isCurrentTake = () => takeToken !== 0 && recordingTakeToken === takeToken;
        const clearLimitTimer = () => {
            const activeLimitTimer = limitTimer;
            limitTimer = null;
            if (!limitTimerFired && activeLimitTimer !== null && activeLimitTimer !== undefined) {
                try {
                    clearTimeout(activeLimitTimer);
                } catch {
                    // Best effort; continue clearing recording state and stopping tracks.
                }
            }
        };
        // A second click while the first waits for the microphone supersedes it.
        const expectedAttemptCount = AppStateAttemptCounts.recordingAttempt + 1;
        let attempt = 0;
        let attemptCount = 0;
        let hasAttempt = false;
        let abandonCountAtStart = recordingAbandonCount;
        const isTakeScalarSuperseded = () =>
            cancelled ||
            limitTimerSuperseded ||
            recordingAbandonCount !== abandonCountAtStart ||
            (takeToken !== 0 && !isCurrentTake());
        const isTakeSuperseded = () =>
            isTakeScalarSuperseded() ||
            (modalWasOpen && !isModalOpen()) ||
            isTakeScalarSuperseded() ||
            (hasAttempt
                ? isAttemptSuperseded("recordingAttempt", attempt, attemptCount)
                : AppStateAttemptCounts.recordingAttempt !== expectedAttemptCount) ||
            isTakeScalarSuperseded();
        const clearOwnedRecordingFields = () => {
            if (cancelRecordingAttempted) {
                clearOwnedAppStateField("cancelRecording", cancel, isCurrentTake);
            }
            if (cleanupRecordingAttempted) {
                clearOwnedAppStateField("cleanupRecording", cleanupTakeHook, isCurrentTake);
            }
            if (mediaRecorderAttempted) {
                clearOwnedAppStateField("mediaRecorder", recorder, isCurrentTake);
            }
        };
        const abortSupersededTake = () => {
            const alreadyCancelled = cancelled;
            cancelled = true;
            if (recorderStarted && cancelTake && !cleanedUp && !alreadyCancelled) {
                const activeCancelTake = cancelTake;
                runCleanupStep("cancel voice recording", () => activeCancelTake(() => false), () => false);
            }
            if (cleanupTake) {
                const wasCleanedUp = cleanedUp;
                cleanupTake(() => false);
                if (wasCleanedUp) {
                    clearOwnedRecordingFields();
                }
            } else {
                runCleanupStep(
                    "stop voice recording stream",
                    () => stopStreamTracks(recorderStream(recorder, () => false) || stream, "voice recording", () => false),
                    () => false
                );
                clearOwnedRecordingFields();
            }
            clearLimitTimer();
        };
        try {
            ({ attempt, count: attemptCount } = nextAttempt("recordingAttempt"));
            hasAttempt = true;
            abandonCountAtStart = recordingAbandonCount;
            if (isTakeSuperseded()) return;
            const nav = globalThis.navigator;
            if (isTakeSuperseded()) return;
            const mediaDevices = nav ? nav.mediaDevices : null;
            if (isTakeSuperseded()) return;
            const getUserMedia = mediaDevices ? mediaDevices.getUserMedia : null;
            if (isTakeSuperseded()) return;
            if (typeof getUserMedia !== "function") {
                throw new TypeError("navigator.mediaDevices.getUserMedia is not a function");
            }
            const isTakeOwned = () => !isTakeSuperseded();
            /** @param {unknown} lateStream */
            const stopSupersededStream = (lateStream) => {
                if (!lateStream) return;
                runCleanupStep(
                    "stop voice recording stream",
                    () =>
                        stopStreamTracks(
                            /** @type {MediaStream | null | undefined} */ (lateStream),
                            "voice recording",
                            () => false
                        ),
                    () => false
                );
            };
            const streamPromise = /** @type {unknown} */ (getUserMedia.call(mediaDevices, { audio: true }));
            if (isTakeSuperseded()) {
                if (streamPromise && (typeof streamPromise === "object" || typeof streamPromise === "function")) {
                    let isNative = attachScriptNativePromiseHandlers(
                        streamPromise,
                        (lateStream) => {
                            stopSupersededStream(lateStream);
                        },
                        () => {}
                    );
                    if (!isNative) {
                        // Non-Promise thenable or hostile constructor: suppress any rejected native
                        // Promise; otherwise fall through to plain-stream cleanup.
                        isNative = suppressScriptNativePromiseRejection(streamPromise);
                    }
                    if (!isNative) {
                        stopSupersededStream(streamPromise);
                    }
                }
                return;
            }
            const streamResult = await awaitOwnedValue(streamPromise, isTakeOwned, {
                fallbackNativePromise: true,
                onSupersededValue: stopSupersededStream,
            });
            stream = /** @type {MediaStream | null} */ (streamResult.value ?? null);
            if (streamResult.superseded || isAttemptStale("recordingAttempt", attempt, attemptCount)) {
                // The dialog was closed, or Record clicked again, meanwhile.
                stopStreamTracks(stream, "voice recording", () => false);
                return;
            }
            if (recordingAbandonCount !== abandonCountAtStart || (modalWasOpen && !isModalOpen())) {
                stopStreamTracks(stream, "voice recording", () => false);
                return;
            }
            if (cancelled) {
                stopStreamTracks(stream, "voice recording", () => false);
                return;
            }
            if (!stream || typeof stream !== "object") {
                throw new Error("Microphone stream is not available");
            }
            // Let the browser choose the format (Safari records audio/mp4,
            // not WAV or WebM); toVoiceSample() decodes whatever it is.
            recorder = new MediaRecorder(stream);
            if (isTakeSuperseded()) {
                abortSupersededTake();
                return;
            }
            takeToken = ++recordingTakeToken;
            mediaRecorderAttempted = true;
            setAppState("mediaRecorder", recorder);
            if (isTakeSuperseded()) {
                abortSupersededTake();
                return;
            }
            // Kept local to this take so an older recorder's async ondataavailable
            // / onstop can neither mix chunks into nor clear a newer take.
            /** @type {Blob[]} */
            const chunks = [];
            let reachedLimit = false;
            // Stop at the sample limit rather than refuse the whole recording
            // once the user stops it.
            const isLimitOwned = () =>
                !cancelled &&
                !cleanedUp &&
                recordingAbandonCount === abandonCountAtStart &&
                isCurrentTake() &&
                !isAttemptSuperseded("recordingAttempt", attempt, attemptCount) &&
                !cancelled &&
                !cleanedUp &&
                recordingAbandonCount === abandonCountAtStart &&
                isCurrentTake();
            const armedLimitTimer = setTimeout(() => {
                limitTimerFired = true;
                limitTimer = null;
                if (!onstopHandled) {
                    limitTimerSuperseded = true;
                }
                if (!isLimitOwned()) {
                    return;
                }
                const recording = readAppStateWithFallback("isRecording", false);
                if (!recording || !isLimitOwned()) {
                    return;
                }
                reachedLimit = true;
                stopRecording();
            }, MAX_VOICE_SAMPLE_S * 1000);
            if (!limitTimerFired) {
                limitTimer = armedLimitTimer;
            }
            const activeRecorder = recorder;
            const activeRecorderObj =
                activeRecorder && (typeof activeRecorder === "object" || typeof activeRecorder === "function")
                    ? /** @type {object} */ (activeRecorder)
                    : null;
            cleanupTake = (isCleanupOwned) => {
                if (cleanedUp) return;
                cleanedUp = true;
                const isStreamOwned =
                    typeof isCleanupOwned === "function"
                        ? () => isCurrentTake() && Boolean(isCleanupOwned()) && isCurrentTake()
                        : isCurrentTake;
                runCleanupStep(
                    "stop voice recording stream",
                    () => stopStreamTracks(recorderStream(activeRecorder, isStreamOwned) || stream, "voice recording", isStreamOwned),
                    isStreamOwned
                );
                clearLimitTimer();
                clearOwnedRecordingFields();
            };
            cleanupTakeHook = () => {
                if (cleanupTake) cleanupTake();
            };
            if (isTakeSuperseded() || reachedLimit || limitTimerFired) {
                abortSupersededTake();
                return;
            }
            cleanupRecordingAttempted = true;
            setAppState("cleanupRecording", cleanupTakeHook);
            if (isTakeSuperseded() || cleanedUp) {
                abortSupersededTake();
                return;
            }
            cancelTake = (isCallerOwned) => {
                cancelled = true;
                if (cleanedUp) return;
                const abandonCountAtCancel = recordingAbandonCount;
                const stopCountAtCancel = recordingStopCount;
                const attemptCountAtCancel = AppStateAttemptCounts.recordingAttempt;
                const hasCancelScalarOwnership = () =>
                    !cleanedUp &&
                    isCurrentTake() &&
                    recordingAbandonCount === abandonCountAtCancel &&
                    recordingStopCount === stopCountAtCancel &&
                    AppStateAttemptCounts.recordingAttempt === attemptCountAtCancel;
                const isCancelOwned = () =>
                    hasCancelScalarOwnership() &&
                    (!isCallerOwned || Boolean(isCallerOwned())) &&
                    hasCancelScalarOwnership() &&
                    (abandonCountAtCancel !== abandonCountAtStart ||
                        !isAttemptSuperseded("recordingAttempt", attempt, attemptCount)) &&
                    hasCancelScalarOwnership();
                if (activeRecorderObj && stoppingRecorders.has(activeRecorderObj)) {
                    if (!cleanedUp && cleanupTake) cleanupTake(isCancelOwned);
                    chunks.length = 0;
                    return;
                }
                if (activeRecorderObj) {
                    stoppingRecorders.add(activeRecorderObj);
                }
                try {
                    const stateRead = tryReadProp(activeRecorder, "state");
                    if (!hasCancelScalarOwnership()) {
                        if (!cleanedUp && cleanupTake) cleanupTake(() => false);
                        chunks.length = 0;
                        return;
                    }
                    const wasInactive = stateRead.ok && stateRead.value === "inactive";
                    const stop = activeRecorder.stop;
                    if (!hasCancelScalarOwnership()) {
                        if (!cleanedUp && cleanupTake) cleanupTake(() => false);
                        chunks.length = 0;
                        return;
                    }
                    if (typeof stop !== "function") {
                        throw new TypeError("MediaRecorder.stop is not a function");
                    }
                    stop.call(activeRecorder);
                    if (wasInactive && !cleanedUp) {
                        if (cleanupTake) {
                            cleanupTake(hasCancelScalarOwnership() ? isCancelOwned : () => false);
                        }
                        chunks.length = 0;
                    }
                } catch (error) {
                    if (isCancelOwned()) {
                        errorScriptQuietly("Could not stop voice recording during cancel:", error);
                    }
                    if (!cleanedUp && cleanupTake) cleanupTake(isCancelOwned);
                    chunks.length = 0;
                } finally {
                    if (activeRecorderObj) {
                        stoppingRecorders.delete(activeRecorderObj);
                    }
                }
            };
            const activeCancelTake = cancelTake;
            cancel = () => {
                if (activeCancelTake) activeCancelTake();
            };
            recordingCancelTakeFns.set(cancel, activeCancelTake);
            cancelRecordingAttempted = true;
            setAppState("cancelRecording", cancel);
            if (isTakeSuperseded() || cleanedUp) {
                abortSupersededTake();
                return;
            }

            const isChunkOwned = () => !onstopHandled && isLimitOwned() && !onstopHandled;
            recorder.ondataavailable = (event) => {
                if (!isChunkOwned()) return;
                try {
                    const chunk = event && event.data;
                    if (!isChunkOwned()) return;
                    if (!chunk || typeof chunk !== "object") return;
                    const size = chunk.size;
                    if (!isChunkOwned()) return;
                    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
                        chunks.push(chunk);
                    }
                } catch {
                    // Ignore malformed or throwing MediaRecorder data events.
                }
            };

            recorder.onstop = async () => {
                if (onstopHandled) return;
                onstopHandled = true;
                if (activeRecorderObj) {
                    recorderOnstopCounts.set(
                        activeRecorderObj,
                        (recorderOnstopCounts.get(activeRecorderObj) || 0) + 1
                    );
                }
                // Release the microphone; otherwise the browser keeps showing
                // it as in use.
                if (cleanupTake) cleanupTake();
                // Closing the dialog while the take is stopping or processing
                // abandons it, and the dialog may since hold a newer recording,
                // which the closeModal()/resetRecordButton() below would stop or overwrite.
                const hasAbandonedScalar = () =>
                    cancelled || recordingAbandonCount !== abandonCountAtStart;
                const abandoned = () =>
                    hasAbandonedScalar() ||
                    isAttemptSuperseded("recordingAttempt", attempt, attemptCount) ||
                    hasAbandonedScalar();
                if (abandoned()) {
                    chunks.length = 0;
                    return;
                }
                // Stop and the sample limit end the take through stopRecording();
                // otherwise the microphone's track ended (unplugged, or access
                // turned off) and the recorder stopped by itself.
                const micEnded = Boolean(readAppStateWithFallback("isRecording", false));
                if (abandoned()) {
                    chunks.length = 0;
                    return;
                }
                if (micEnded) {
                    onstopShownProcessing = true;
                    showRecordingProcessing();
                }
                if (abandoned()) {
                    chunks.length = 0;
                    return;
                }
                const takenChunks = chunks.splice(0);
                let rawAudioPromise;
                let takeAbandoned = false;
                try {
                    const mimeType = recorderMimeType(activeRecorder, () => !abandoned());
                    if (abandoned()) return;
                    const BlobCtor = Blob;
                    if (abandoned()) return;
                    const audioBlob = new BlobCtor(takenChunks, { type: mimeType });
                    if (abandoned()) return;
                    const readArrayBuffer = audioBlob.arrayBuffer;
                    if (abandoned()) return;
                    if (typeof readArrayBuffer !== "function") {
                        throw new TypeError("audioBlob.arrayBuffer is not a function");
                    }
                    const isTakeNotAbandoned = () => {
                        if (takeAbandoned) return false;
                        if (abandoned()) {
                            takeAbandoned = true;
                            return false;
                        }
                        return true;
                    };
                    rawAudioPromise = readArrayBuffer.call(audioBlob);
                    if (!isTakeNotAbandoned()) {
                        suppressScriptNativePromiseRejection(rawAudioPromise);
                        return;
                    }
                    const rawAudioResult = await awaitOwnedValue(rawAudioPromise, isTakeNotAbandoned, {
                        fallbackNativePromise: true,
                    });
                    if (rawAudioResult.superseded || !isTakeNotAbandoned()) return;
                    const rawAudio = /** @type {ArrayBuffer} */ (rawAudioResult.value);
                    // The encoder can add a few milliseconds past the limit.
                    const { base64, durationS } = await toVoiceSample(
                        rawAudio,
                        { clip: true },
                        isTakeNotAbandoned
                    );
                    if (!base64 || !isTakeNotAbandoned()) return;
                    const micStopped = micEnded
                        ? `The microphone stopped after ${durationS.toFixed(1)} s: it was unplugged or ` +
                          "the browser's access to it was turned off. "
                        : "";
                    if (micEnded && durationS < MIN_VOICE_SAMPLE_S) {
                        // Stop refuses takes this short too; keep the name for another take.
                        const modalGenBeforeReset = modalStateChangeCount;
                        const modalOpenBeforeReset = modalOpenAttemptCount;
                        const dialogGenBeforeReset = showModalGeneration;
                        resetRecordButton();
                        if (
                            abandoned() ||
                            modalStateChangeCount !== modalGenBeforeReset ||
                            modalOpenAttemptCount !== modalOpenBeforeReset ||
                            showModalGeneration !== dialogGenBeforeReset
                        ) {
                            return;
                        }
                        AppUI.showModal(
                            micStopped +
                            `A recording of at least ${MIN_VOICE_SAMPLE_S} seconds is required, so this one ` +
                            "was discarded. Check the microphone and record again."
                        );
                        return;
                    }
                    const modalGenBeforeAdd = modalStateChangeCount;
                    const modalOpenBeforeAdd = modalOpenAttemptCount;
                    const dialogGenBeforeAdd = showModalGeneration;
                    const selectionGenBeforeAdd = brandedVoiceSelectionGeneration;
                    const voiceCountBeforeAdd = AppStateAttemptCounts.voiceAttempt;
                    const expectedVoiceCount = voiceCountBeforeAdd + 1;
                    const expectedAddGen = addBrandedVoiceGeneration + 1;
                    if (!addBrandedVoice(voiceName, base64)) {
                        if (
                            abandoned() ||
                            modalStateChangeCount !== modalGenBeforeAdd ||
                            modalOpenAttemptCount !== modalOpenBeforeAdd ||
                            showModalGeneration !== dialogGenBeforeAdd ||
                            addBrandedVoiceGeneration !== expectedAddGen ||
                            brandedVoiceSelectionGeneration !== selectionGenBeforeAdd ||
                            AppStateAttemptCounts.voiceAttempt !== voiceCountBeforeAdd
                        ) {
                            return;
                        }
                        throw new Error("the voice menu is unavailable.");
                    }
                    const voiceBump = AppStateAttemptLastBumped.voiceAttempt;
                    const postVoiceRecord =
                        voiceBump && voiceBump.count === expectedVoiceCount
                            ? voiceBump
                            : { count: expectedVoiceCount, attempt: undefined };
                    const hasVoiceSelectionScalars = () =>
                        addBrandedVoiceGeneration === expectedAddGen &&
                        lastSelectedBrandedVoiceGen === expectedAddGen &&
                        brandedVoiceSelectionGeneration === selectionGenBeforeAdd + 1;
                    const isVoiceSelectionOwned = () =>
                        hasVoiceSelectionScalars() &&
                        !isAttemptRecordSuperseded("voiceAttempt", postVoiceRecord) &&
                        hasVoiceSelectionScalars();
                    const isPostAddModalOwned = () =>
                        modalStateChangeCount === modalGenBeforeAdd &&
                        modalOpenAttemptCount === modalOpenBeforeAdd &&
                        showModalGeneration === dialogGenBeforeAdd;
                    if (
                        abandoned() ||
                        !isPostAddModalOwned() ||
                        !isVoiceSelectionOwned() ||
                        !isPostAddModalOwned() ||
                        hasAbandonedScalar()
                    ) {
                        return;
                    }
                    // Close first, so the message dialog returns focus to the page.
                    if (
                        !closeModal() ||
                        modalOpenAttemptCount !== modalOpenBeforeAdd ||
                        showModalGeneration !== dialogGenBeforeAdd
                    ) {
                        return;
                    }
                    const modalGenAfterClose = modalStateChangeCount;
                    if (
                        !isVoiceSelectionOwned() ||
                        modalStateChangeCount !== modalGenAfterClose ||
                        modalOpenAttemptCount !== modalOpenBeforeAdd ||
                        showModalGeneration !== dialogGenBeforeAdd
                    ) {
                        return;
                    }
                    AppUI.showModal(
                        (reachedLimit ? `Recording stopped at the ${formatMinutes(MAX_VOICE_SAMPLE_S)} limit. ` : "") +
                        micStopped +
                        `New branded voice "${voiceName}" has been created and selected. ` +
                        "It applies from the next connection."
                    );
                } catch (error) {
                    let abandonedBeforeSuppress = takeAbandoned || abandoned();
                    const observeAbandoned = () => {
                        if (!abandonedBeforeSuppress && abandoned()) {
                            abandonedBeforeSuppress = true;
                        }
                    };
                    suppressScriptNativePromiseRejection(rawAudioPromise, observeAbandoned);
                    if (abandonedBeforeSuppress || abandoned()) return;
                    const modalGenBeforeReset = modalStateChangeCount;
                    const modalOpenBeforeReset = modalOpenAttemptCount;
                    const dialogGenBeforeReset = showModalGeneration;
                    const hasErrorUiScalars = () =>
                        modalStateChangeCount === modalGenBeforeReset &&
                        modalOpenAttemptCount === modalOpenBeforeReset &&
                        showModalGeneration === dialogGenBeforeReset;
                    const isErrorUiSuperseded = () =>
                        !hasErrorUiScalars() || abandoned() || !hasErrorUiScalars();
                    errorScriptQuietly("Could not process the recording:", error);
                    if (isErrorUiSuperseded()) return;
                    resetRecordButton();
                    if (isErrorUiSuperseded()) return;
                    const reason = errorReason(error);
                    if (isErrorUiSuperseded()) return;
                    AppUI.showModal(`Could not process the recording: ${reason}`);
                }
            };

            /** @returns {"continue" | "return" | "abort"} */
            const preStartStatus = () => {
                const wasProcessingOnstop = onstopShownProcessing;
                if (isTakeSuperseded()) return "abort";
                if (onstopShownProcessing) {
                    if (!wasProcessingOnstop && isTakeSuperseded()) return "abort";
                    return "return";
                }
                return cleanedUp ? "abort" : "continue";
            };
            const statusAfterOnstopAssign = preStartStatus();
            if (statusAfterOnstopAssign !== "continue") {
                if (statusAfterOnstopAssign === "abort") abortSupersededTake();
                return;
            }
            const stopCountAtStart = recordingStopCount;
            const isTakeStillRecording = () => {
                if (recordingStopCount !== stopCountAtStart || isTakeScalarSuperseded() || cleanedUp) return false;
                if (AppStateFallback.isRecording.active) return Boolean(AppStateFallback.isRecording.value);
                const stateRead = tryReadProp(AppState, "isRecording");
                if (recordingStopCount !== stopCountAtStart || isTakeScalarSuperseded() || cleanedUp) return false;
                if (AppStateFallback.isRecording.active) return Boolean(AppStateFallback.isRecording.value);
                return !stateRead.ok || Boolean(stateRead.value);
            };
            /**
             * @param {boolean} preserveAnyOnstop
             * @returns {"continue" | "return" | "abort"}
             */
            const postStartStatus = (preserveAnyOnstop = true) => {
                if (recordingStopCount !== stopCountAtStart) return "return";
                const isPreservedOnstop = () => (preserveAnyOnstop ? onstopHandled : onstopShownProcessing);
                const wasPreservedOnstop = isPreservedOnstop();
                if (isTakeSuperseded()) {
                    return recordingStopCount !== stopCountAtStart ? "return" : "abort";
                }
                if (recordingStopCount !== stopCountAtStart) return "return";
                if (isPreservedOnstop()) {
                    if (!wasPreservedOnstop && isTakeSuperseded()) {
                        return recordingStopCount !== stopCountAtStart ? "return" : "abort";
                    }
                    return "return";
                }
                return cleanedUp ? "abort" : "continue";
            };
            const startRecorder = recorder.start;
            if (recordingStopCount !== stopCountAtStart) {
                if (!cleanedUp) abortSupersededTake();
                return;
            }
            const wasProcessingBeforeStart = onstopShownProcessing;
            if (isTakeSuperseded()) {
                if (recordingStopCount !== stopCountAtStart && cleanedUp) return;
                abortSupersededTake();
                return;
            }
            if (recordingStopCount !== stopCountAtStart) {
                if (!cleanedUp) abortSupersededTake();
                return;
            }
            if (onstopShownProcessing) {
                if (!wasProcessingBeforeStart && isTakeSuperseded()) {
                    if (recordingStopCount !== stopCountAtStart && cleanedUp) return;
                    abortSupersededTake();
                }
                return;
            }
            if (cleanedUp) {
                abortSupersededTake();
                return;
            }
            if (typeof startRecorder !== "function") {
                throw new TypeError("recorder.start is not a function");
            }
            startRecorder.call(recorder);
            recorderStarted = true;
            const statusAfterStart = postStartStatus(false);
            if (statusAfterStart !== "continue") {
                if (statusAfterStart === "abort") abortSupersededTake();
                return;
            }
            const startedAt = readPerformanceNow();
            const statusAfterNow = postStartStatus(false);
            if (statusAfterNow !== "continue") {
                if (statusAfterNow === "abort") abortSupersededTake();
                return;
            }
            setAppState("recordingStartTime", startedAt);
            const statusAfterStartTime = postStartStatus(false);
            if (statusAfterStartTime !== "continue") {
                if (statusAfterStartTime === "abort") abortSupersededTake();
                return;
            }
            /** @param {number} [expectedUiGen] */
            const abortLiveTakeAfterIsRecordingSet = (expectedUiGen = 0) => {
                const shouldResetUi =
                    expectedUiGen !== 0 &&
                    limitTimerSuperseded &&
                    !reachedLimit &&
                    isCurrentTake() &&
                    recordButtonUiGeneration === expectedUiGen &&
                    recordingAbandonCount === abandonCountAtStart;
                if (isCurrentTake()) {
                    writeAppStateWithFallback(
                        "isRecording",
                        false,
                        "clear isRecording",
                        () => isCurrentTake() && recordingStopCount === stopCountAtStart
                    );
                }
                abortSupersededTake();
                if (
                    shouldResetUi &&
                    isCurrentTake() &&
                    recordButtonUiGeneration === expectedUiGen &&
                    recordingAbandonCount === abandonCountAtStart
                ) {
                    resetRecordButton();
                }
            };
            setAppState("isRecording", true);
            const statusAfterIsRecording = postStartStatus();
            if (statusAfterIsRecording !== "continue") {
                if (statusAfterIsRecording === "abort") {
                    abortLiveTakeAfterIsRecordingSet();
                } else if (
                    onstopHandled &&
                    recordingStopCount === stopCountAtStart &&
                    isCurrentTake() &&
                    readAppStateWithFallback("isRecording", false)
                ) {
                    writeAppStateWithFallback(
                        "isRecording",
                        false,
                        "clear isRecording",
                        () => isCurrentTake() && recordingStopCount === stopCountAtStart
                    );
                }
                return;
            }
            if (!isTakeStillRecording()) {
                if (postStartStatus() === "abort") {
                    abortLiveTakeAfterIsRecordingSet();
                }
                return;
            }

            const recordingUiGen = ++recordButtonUiGeneration;
            const hasRecordingUiScalars = () =>
                recordButtonUiGeneration === recordingUiGen &&
                recordingStopCount === stopCountAtStart &&
                !isTakeScalarSuperseded() &&
                !cleanedUp;
            const isRecordingUiOwned = () =>
                hasRecordingUiScalars() &&
                !isTakeSuperseded() &&
                hasRecordingUiScalars() &&
                isTakeStillRecording() &&
                hasRecordingUiScalars();
            AppUI.setButtonWithIcon("recordButton", "stop", "Stop Recording", isRecordingUiOwned);
            const statusAfterButton = postStartStatus();
            if (statusAfterButton !== "continue") {
                if (statusAfterButton === "abort") abortLiveTakeAfterIsRecordingSet(recordingUiGen);
                return;
            }
            if (!isRecordingUiOwned()) {
                if (postStartStatus() === "abort") {
                    abortLiveTakeAfterIsRecordingSet(recordingUiGen);
                }
                return;
            }
            setOwnedText(
                AppUI,
                "recordStatus",
                `Recording... (Please speak for at least 10 seconds; it stops at ${formatMinutes(MAX_VOICE_SAMPLE_S)})`,
                isRecordingUiOwned
            );
            if (postStartStatus() === "abort") {
                abortLiveTakeAfterIsRecordingSet(recordingUiGen);
                return;
            }
        } catch (error) {
            const alreadyCancelled = cancelled;
            cancelled = true;
            const isCatchFallbackScalarSuperseded = () =>
                alreadyCancelled ||
                recordingAbandonCount !== abandonCountAtStart ||
                (takeToken !== 0 && !isCurrentTake()) ||
                AppStateAttemptCounts.recordingAttempt !== (hasAttempt ? attemptCount : expectedAttemptCount);
            const isCatchFallbackSuperseded = () =>
                isCatchFallbackScalarSuperseded() ||
                (modalWasOpen && !isModalOpen()) ||
                isCatchFallbackScalarSuperseded();
            const isCatchCancelOwned = () =>
                !isCatchFallbackSuperseded() &&
                (!hasAttempt || !isAttemptSuperseded("recordingAttempt", attempt, attemptCount)) &&
                !isCatchFallbackScalarSuperseded();
            if (recorderStarted && cancelTake && !cleanedUp && !alreadyCancelled) {
                const activeCancelTake = cancelTake;
                runCleanupStep("cancel voice recording", () => activeCancelTake(isCatchCancelOwned), isCatchCancelOwned);
            }
            if (cleanupTake) {
                const wasCleanedUp = cleanedUp;
                cleanupTake(isCatchCancelOwned);
                if (wasCleanedUp) {
                    clearOwnedRecordingFields();
                }
                clearLimitTimer();
            } else {
                const isCatchStreamOwned = () => !isCatchFallbackSuperseded();
                runCleanupStep(
                    "stop voice recording stream",
                    () => stopStreamTracks(recorderStream(recorder, isCatchStreamOwned) || stream, "voice recording", isCatchStreamOwned),
                    isCatchStreamOwned
                );
                clearLimitTimer();
                clearOwnedRecordingFields();
            }
            const superseded =
                isCatchFallbackSuperseded() ||
                (hasAttempt && isAttemptSuperseded("recordingAttempt", attempt, attemptCount)) ||
                isCatchFallbackScalarSuperseded();
            const modalGenBeforeReset = modalStateChangeCount;
            const modalOpenBeforeReset = modalOpenAttemptCount;
            const dialogGenBeforeReset = showModalGeneration;
            const hasCatchUiModalScalars = () =>
                modalStateChangeCount === modalGenBeforeReset &&
                modalOpenAttemptCount === modalOpenBeforeReset &&
                showModalGeneration === dialogGenBeforeReset;
            const isCatchUiSuperseded = () =>
                !hasCatchUiModalScalars() ||
                isCatchFallbackSuperseded() ||
                (hasAttempt &&
                    (recorderStarted
                        ? isAttemptSuperseded("recordingAttempt", attempt, attemptCount)
                        : isAttemptDataValueSuperseded("recordingAttempt", attempt))) ||
                isCatchFallbackScalarSuperseded() ||
                !hasCatchUiModalScalars();
            if (hasAttempt && !superseded) {
                writeAppStateWithFallback(
                    "isRecording",
                    false,
                    "clear isRecording",
                    () =>
                        !isCatchFallbackSuperseded() &&
                        !isAttemptSuperseded("recordingAttempt", attempt, attemptCount) &&
                        !isCatchFallbackScalarSuperseded()
                );
            }
            if (superseded || isCatchUiSuperseded()) return;
            errorScriptQuietly("Could not start the reference voice recording:", error);
            if (isCatchUiSuperseded()) return;
            if (recorderStarted) {
                resetRecordButton();
                if (isCatchUiSuperseded()) return;
            }
            const errName = errorName(error);
            if (isCatchUiSuperseded()) return;
            const modalText =
                errName === "NotAllowedError"
                    ? "Could not access the microphone. Please check your browser permissions."
                    : `Could not start recording: ${deviceErrorReason(error)}`;
            if (isCatchUiSuperseded()) return;
            AppUI.showModal(modalText);
        }
    }
}

/** Stops the voice recording in progress; its onstop handler processes it. */
function stopRecording() {
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const modalGenAtStart = modalStateChangeCount;
    const modalOpenAtStart = modalOpenAttemptCount;
    const dialogGenAtStart = showModalGeneration;
    let expectedStopCount = recordingStopCount;
    const attemptCountAtStart = AppStateAttemptCounts.recordingAttempt;
    const attemptReadAtStart = tryReadProp(AppState, "recordingAttempt");
    const isSameTakeExceptStopCounters = () =>
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart &&
        modalStateChangeCount === modalGenAtStart &&
        AppStateAttemptCounts.recordingAttempt === attemptCountAtStart;
    const isSameTakeCounters = () =>
        isSameTakeExceptStopCounters() && recordingStopCount === expectedStopCount;
    const isSameTake = () => {
        if (!isSameTakeCounters()) return false;
        if (attemptReadAtStart.ok) {
            const currentAttempt = readProp(AppState, "recordingAttempt", attemptReadAtStart.value);
            if (!isSameTakeCounters() || !isSameAttemptValue(currentAttempt, attemptReadAtStart.value)) return false;
        }
        return true;
    };
    const isTakeSupersededBeyondStop = () => {
        if (recordingStopCount === expectedStopCount) return true;
        if (!isSameTakeExceptStopCounters()) return true;
        if (attemptReadAtStart.ok) {
            const currentAttempt = readProp(AppState, "recordingAttempt", attemptReadAtStart.value);
            if (!isSameTakeExceptStopCounters() || !isSameAttemptValue(currentAttempt, attemptReadAtStart.value)) {
                return true;
            }
        }
        return false;
    };
    if (!isSameTake()) return;

    /** @type {MediaRecorder | null | undefined} */
    let recorder = null;
    /** @type {unknown} */
    let stopError = null;
    let hasStopError = false;
    try {
        recorder = AppState.mediaRecorder;
    } catch (error) {
        stopError = error;
        hasStopError = true;
    }
    if (!isSameTake()) return;

    /** @type {(() => void) | null | undefined} */
    let staleCleanupBeforeStop = null;
    /**
     * @param {(() => void) | null | undefined} [cleanupHook=staleCleanupBeforeStop]
     */
    const cleanupSupersededBeforeStop = (cleanupHook = staleCleanupBeforeStop) => {
        if (!recorder || !isTakeSupersededBeyondStop()) return;
        cleanupActiveRecording(recorder, cleanupHook, {
            isSameTake: () => false,
            cleanupAlreadyCleared: true,
            cancelAlreadyCleared: true,
        });
    };

    const cleanupReadBeforeStop =
        !hasStopError && recorder ? tryReadProp(AppState, "cleanupRecording") : null;
    if (!isSameTake()) {
        cleanupSupersededBeforeStop(null);
        return;
    }
    staleCleanupBeforeStop =
        cleanupReadBeforeStop && cleanupReadBeforeStop.ok
            ? /** @type {(() => void) | null | undefined} */ (cleanupReadBeforeStop.value)
            : null;
    const cancelReadBeforeStop =
        !hasStopError && recorder ? tryReadProp(AppState, "cancelRecording") : null;
    if (!isSameTake()) {
        cleanupSupersededBeforeStop(staleCleanupBeforeStop);
        return;
    }

    let stopped = false;
    let inactiveStopped = false;
    let onstopRanDuringStop = false;
    let clearedIsRecording = false;
    let uiGenBeforeStop = recordButtonUiGeneration;
    if (!hasStopError && recorder) {
        try {
            const stateRead = tryReadProp(recorder, "state");
            if (!isSameTake()) {
                cleanupSupersededBeforeStop();
                return;
            }
            const wasInactive = stateRead.ok && stateRead.value === "inactive";
            const stop = recorder.stop;
            if (!isSameTake()) {
                cleanupSupersededBeforeStop();
                return;
            }
            if (typeof stop === "function") {
                const recorderObj =
                    typeof recorder === "object" || typeof recorder === "function"
                        ? /** @type {object} */ (recorder)
                        : null;
                if (recorderObj && stoppingRecorders.has(recorderObj)) return;
                // Clear isRecording before invoking recorder.stop() so a custom/mock
                // MediaRecorder firing onstop synchronously does not misclassify
                // this intentional stop as an unplugged microphone.
                expectedStopCount = ++recordingStopCount;
                writeAppStateWithFallback("isRecording", false, "clear isRecording", isSameTake);
                clearedIsRecording = true;
                if (!isSameTake()) {
                    cleanupSupersededBeforeStop();
                    return;
                }
                const onstopCountBeforeStop = recorderObj ? recorderOnstopCounts.get(recorderObj) || 0 : 0;
                uiGenBeforeStop = recordButtonUiGeneration;
                if (recorderObj) {
                    stoppingRecorders.add(recorderObj);
                }
                try {
                    stop.call(recorder);
                } finally {
                    if (recorderObj) {
                        stoppingRecorders.delete(recorderObj);
                    }
                    onstopRanDuringStop = Boolean(
                        recorderObj && (recorderOnstopCounts.get(recorderObj) || 0) !== onstopCountBeforeStop
                    );
                }
                if (wasInactive) {
                    // Per MediaRecorder spec, stop() on an inactive recorder returns
                    // without throwing or firing onstop; fall through to cleanup and
                    // UI reset instead of locking #recordButton on "Processing...".
                    inactiveStopped = true;
                } else {
                    stopped = true;
                }
            } else {
                stopError = new Error("recorder is unavailable.");
                hasStopError = true;
            }
        } catch (error) {
            stopError = error;
            hasStopError = true;
        }
    }
    /**
     * @param {() => boolean} checkSameTake
     * @returns {boolean}
     */
    const isRecorderReplacedOrSuperseded = (checkSameTake) => {
        if (!checkSameTake()) return true;
        if (!recorder) return false;
        const current = tryReadProp(AppState, "mediaRecorder");
        if (current.ok && current.value != null && current.value !== recorder) {
            return true;
        }
        return !checkSameTake();
    };
    if (stopped || onstopRanDuringStop) {
        if (isRecorderReplacedOrSuperseded(isSameTake) || recordButtonUiGeneration !== uiGenBeforeStop) return;
        showRecordingProcessing(true);
        return;
    }
    const needsFallbackCleanup = hasStopError || inactiveStopped;
    /**
     * @param {(() => void) | null | undefined} cleanupHook
     */
    const cleanupSupersededRecorder = (cleanupHook) => {
        if (!recorder || !needsFallbackCleanup) return;
        cleanupActiveRecording(recorder, cleanupHook, {
            isSameTake: () => false,
            cancelAlreadyCleared: true,
        });
    };

    if (isRecorderReplacedOrSuperseded(isSameTake)) {
        cleanupSupersededRecorder(staleCleanupBeforeStop);
        return;
    }

    const cleanupRead = cleanupReadBeforeStop ?? tryReadProp(AppState, "cleanupRecording");
    const cleanup = /** @type {(() => void) | null | undefined} */ (cleanupRead.value);
    if (!isSameTake()) {
        cleanupSupersededRecorder(cleanup);
        return;
    }
    const cancelRead = cancelReadBeforeStop ?? tryReadProp(AppState, "cancelRecording");
    if (!isSameTake()) {
        cleanupSupersededRecorder(cleanup);
        return;
    }
    const hadActiveTake =
        !needsFallbackCleanup &&
        (Boolean(readAppStateWithFallback("isRecording", false)) ||
            !cleanupRead.ok ||
            cleanup != null ||
            !cancelRead.ok ||
            cancelRead.value != null);
    if (!isSameTake()) {
        cleanupSupersededRecorder(cleanup);
        return;
    }
    const shouldReport = hasStopError || (!inactiveStopped && hadActiveTake);
    const error = hasStopError ? stopError : new Error("recorder is unavailable.");
    if (shouldReport) {
        errorScriptQuietly("Could not stop the reference voice recording:", error);
        if (isRecorderReplacedOrSuperseded(isSameTake)) {
            cleanupSupersededRecorder(cleanup);
            return;
        }
    }
    expectedStopCount = ++recordingStopCount;
    const hasScalarOwnershipAfterBump = () =>
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart &&
        modalStateChangeCount === modalGenAtStart &&
        recordingStopCount === expectedStopCount;
    const bumpedAfterFail = bumpAttempt("recordingAttempt", "bump recordingAttempt", hasScalarOwnershipAfterBump);
    const isSameTakeCountersAfterBump = () =>
        hasScalarOwnershipAfterBump() &&
        AppStateAttemptCounts.recordingAttempt === bumpedAfterFail.count;
    const attemptReadAfterBump =
        bumpedAfterFail.attempt === undefined && isSameTakeCountersAfterBump()
            ? tryReadProp(AppState, "recordingAttempt")
            : null;
    const isSameTakeAfterBump = () => {
        if (!isSameTakeCountersAfterBump() || isAttemptRecordSuperseded("recordingAttempt", bumpedAfterFail)) {
            return false;
        }
        if (attemptReadAfterBump && attemptReadAfterBump.ok) {
            const currentAttempt = readProp(AppState, "recordingAttempt", attemptReadAfterBump.value);
            if (!isSameTakeCountersAfterBump() || !isSameAttemptValue(currentAttempt, attemptReadAfterBump.value)) {
                return false;
            }
        }
        return isSameTakeCountersAfterBump();
    };
    if (isRecorderReplacedOrSuperseded(isSameTakeAfterBump)) {
        cleanupSupersededRecorder(cleanup);
        return;
    }
    if (!clearedIsRecording || readAppStateWithFallback("isRecording", false)) {
        if (isRecorderReplacedOrSuperseded(isSameTakeAfterBump)) {
            cleanupSupersededRecorder(cleanup);
            return;
        }
        writeAppStateWithFallback(
            "isRecording",
            false,
            "clear isRecording",
            () => !isRecorderReplacedOrSuperseded(isSameTakeAfterBump)
        );
    }
    if (isRecorderReplacedOrSuperseded(isSameTakeAfterBump)) {
        cleanupSupersededRecorder(cleanup);
        return;
    }
    if (needsFallbackCleanup || hadActiveTake) {
        cleanupActiveRecording(recorder, cleanup, {
            isSameTake: isSameTakeAfterBump,
            cleanupUnreadable: !cleanupRead.ok,
            hasExpectedCancel: cancelRead.ok,
            expectedCancel: cancelRead.ok
                ? /** @type {(() => void) | null} */ (cancelRead.value ?? null)
                : undefined,
        });
    }
    if (isRecorderReplacedOrSuperseded(isSameTakeAfterBump)) return;
    const isErrorModalSuperseded = () =>
        isRecorderReplacedOrSuperseded(isSameTakeAfterBump) ||
        modalOpenAttemptCount !== modalOpenAtStart ||
        showModalGeneration !== dialogGenAtStart;
    if (!inactiveStopped || recordButtonUiGeneration === uiGenBeforeStop) {
        resetRecordButton();
    }
    if (isErrorModalSuperseded()) return;
    if (shouldReport) {
        const reason = errorReason(error);
        if (isErrorModalSuperseded()) return;
        AppUI.showModal(`Could not stop recording: ${reason}`);
    }
}

/**
 * The take is over; its onstop handler is processing it.
 * @param {boolean} [skipClearIsRecording=false]
 */
function showRecordingProcessing(skipClearIsRecording = false) {
    const uiGen = ++recordButtonUiGeneration;
    const modalGenAtStart = modalStateChangeCount;
    const takeTokenAtStart = recordingTakeToken;
    const abandonCountAtStart = recordingAbandonCount;
    const recordingRecord = snapshotAttempt("recordingAttempt");
    const hasScalarOwnership = () =>
        recordButtonUiGeneration === uiGen &&
        modalStateChangeCount === modalGenAtStart &&
        recordingTakeToken === takeTokenAtStart &&
        recordingAbandonCount === abandonCountAtStart;
    const isStillOwned = () =>
        hasScalarOwnership() &&
        !isAttemptRecordSuperseded("recordingAttempt", recordingRecord) &&
        hasScalarOwnership();
    if (!isStillOwned()) return;
    if (!skipClearIsRecording) {
        writeAppStateWithFallback("isRecording", false, "clear isRecording", isStillOwned);
        if (!isStillOwned()) return;
    }
    runCleanupStep(
        "disable recordButton",
        () => setOwnedDisabled(AppUI, "recordButton", true, isStillOwned),
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "set processing recordStatus",
        () => setOwnedText(AppUI, "recordStatus", "Processing recorded sample...", isStillOwned),
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "show processingSpinner",
        () => setOwnedHidden(AppUI, "processingSpinner", false, isStillOwned),
        isStillOwned
    );
    if (!isStillOwned()) return;
    runCleanupStep(
        "set processing recordButton label",
        () => AppUI.setButtonWithIcon("recordButton", "hourglass_empty", "Processing...", isStillOwned),
        isStillOwned
    );
}

/**
 * Encodes a Web Audio AudioBuffer into a 16-bit little-endian PCM WAV Blob.
 * @param {AudioBuffer} abuffer
 * @returns {Blob}
 */
function bufferToWave(abuffer) {
    if (!abuffer || typeof abuffer !== "object") {
        throw new Error("invalid audio buffer.");
    }
    const getChannelData = abuffer.getChannelData;
    if (typeof getChannelData !== "function") {
        throw new Error("invalid audio buffer.");
    }
    const numOfChan = abuffer.numberOfChannels;
    const sampleCount = abuffer.length;
    const sampleRate = abuffer.sampleRate;
    if (
        !Number.isInteger(numOfChan) ||
        numOfChan <= 0 ||
        numOfChan > 0x7fff ||
        !Number.isSafeInteger(sampleCount) ||
        sampleCount <= 0 ||
        !Number.isFinite(sampleRate)
    ) {
        throw new Error("it contains no audio.");
    }
    const headerSampleRate = Math.round(sampleRate);
    if (headerSampleRate <= 0 || headerSampleRate > 0xffffffff) {
        throw new Error("it contains no audio.");
    }
    const byteRate = headerSampleRate * 2 * numOfChan;
    const dataBytes = sampleCount * numOfChan * 2;
    const length = dataBytes + 44;
    if (
        !Number.isSafeInteger(length) ||
        length > 0xffffffff ||
        !Number.isFinite(byteRate) ||
        byteRate > 0xffffffff
    ) {
        throw new Error("audio sample is too large to encode.");
    }
    const channels = [];
    for (let i = 0; i < numOfChan; i++) {
        const channel = getChannelData.call(abuffer, i);
        if (!channel || typeof channel !== "object") {
            throw new Error("it contains no audio.");
        }
        const channelLength = channel.length;
        if (!Number.isFinite(channelLength) || channelLength < sampleCount) {
            throw new Error("it contains no audio.");
        }
        channels.push(channel);
    }

    const buffer = new ArrayBuffer(length);
    const view = new DataView(buffer);
    let pos = 0;

    function setUint16(data) {
        view.setUint16(pos, data, true);
        pos += 2;
    }

    function setUint32(data) {
        view.setUint32(pos, data, true);
        pos += 4;
    }

    // write WAVE header
    setUint32(0x46464952); // "RIFF"
    setUint32(length - 8); // file length - 8
    setUint32(0x45564157); // "WAVE"

    setUint32(0x20746d66); // "fmt " chunk
    setUint32(16); // length = 16
    setUint16(1); // PCM (uncompressed)
    setUint16(numOfChan);
    setUint32(headerSampleRate);
    setUint32(byteRate); // avg. bytes/sec
    setUint16(numOfChan * 2); // block-align
    setUint16(16); // 16-bit

    setUint32(0x61746164); // "data" - chunk
    setUint32(dataBytes); // chunk length

    // write interleaved data
    for (let offset = 0; offset < sampleCount; offset++) {
        for (let i = 0; i < numOfChan; i++) {
            const raw = channels[i][offset];
            const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
            const sample = (clamped < 0 ? clamped * 32768 : clamped * 32767) | 0;
            view.setInt16(pos, sample, true);
            pos += 2;
        }
    }

    return new Blob([view], { type: "audio/wav" });
}

/**
 * @param {Blob} blob
 * @param {string} filename
 * @param {() => boolean} [isStillOwned]
 */
function downloadBlob(blob, filename, isStillOwned) {
    if (isStillOwned && !isStillOwned()) return;
    /** @type {Document} */
    let doc;
    /** @type {typeof URL} */
    let urlApi;
    /** @type {(obj: Blob | MediaSource) => string} */
    let createObjectURL;
    /** @type {HTMLAnchorElement} */
    let a;
    /** @type {() => void} */
    let click;
    try {
        const candidateDoc = globalThis.document;
        if (isStillOwned && !isStillOwned()) return;
        if (!candidateDoc) return;
        doc = candidateDoc;
        const candidateUrl = globalThis.URL;
        if (isStillOwned && !isStillOwned()) return;
        if (!candidateUrl) return;
        urlApi = candidateUrl;
        const createUrl = urlApi.createObjectURL;
        if (isStillOwned && !isStillOwned()) return;
        if (typeof createUrl !== "function") return;
        createObjectURL = createUrl;
        const createElement = doc.createElement;
        if (isStillOwned && !isStillOwned()) return;
        if (typeof createElement !== "function") return;
        const created = /** @type {HTMLAnchorElement | null} */ (createElement.call(doc, "a"));
        if (isStillOwned && !isStillOwned()) return;
        if (!created) return;
        const clickFn = created.click;
        if (isStillOwned && !isStillOwned()) return;
        if (typeof clickFn !== "function") return;
        a = created;
        click = clickFn;
    } catch (error) {
        if (isStillOwned && !isStillOwned()) return;
        warnScriptQuietly("Could not create download link:", error);
        return;
    }
    const url = createObjectURL.call(urlApi, blob);
    /** @type {HTMLElement | null} */
    let body = null;
    let appended = false;
    try {
        if (isStillOwned && !isStillOwned()) return;
        try {
            body = doc.body;
        } catch {
            // Fall back to clicking the detached anchor when document.body throws.
        }
        if (isStillOwned && !isStillOwned()) return;
        const style = a.style;
        if (isStillOwned && !isStillOwned()) return;
        if (style) {
            style.display = "none";
            if (isStillOwned && !isStillOwned()) return;
        }
        a.href = url;
        if (isStillOwned && !isStillOwned()) return;
        a.download = filename;
        if (isStillOwned && !isStillOwned()) return;
        if (body) {
            const appendChild = body.appendChild;
            if (isStillOwned && !isStillOwned()) return;
            if (typeof appendChild === "function") {
                appendChild.call(body, a);
                appended = true;
                if (isStillOwned && !isStillOwned()) return;
            }
        }
        click.call(a);
    } finally {
        if (appended && body) {
            try {
                if (a.parentNode !== null) {
                    const removeChild = body.removeChild;
                    if (typeof removeChild === "function") {
                        removeChild.call(body, a);
                    }
                }
            } catch {
                // Element may already have been detached or moved.
            }
        }
        try {
            const revoke = urlApi.revokeObjectURL;
            if (typeof revoke === "function") {
                revoke.call(urlApi, url);
            }
        } catch {
            // Ignore revocation errors so cleanup still completes.
        }
    }
}

let schedulingDisableGeneration = 0;

function toggleSchedulingDisable() {
    const gen = ++schedulingDisableGeneration;
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        schedulingDisableGeneration === gen && restoreSettingsGeneration === restoreAtStart;
    const isBlocking = AppUI.getValue("toolBehavior") === "BLOCKING";
    if (!isStillOwned()) return;
    AppUI.setSelectDisabled("fcScheduling", isBlocking, isStillOwned);
}

let avatarModeToggleGeneration = 0;

function toggleAvatarMode() {
    const gen = ++avatarModeToggleGeneration;
    const restoreAtStart = restoreSettingsGeneration;
    const isStillOwned = () =>
        avatarModeToggleGeneration === gen && restoreSettingsGeneration === restoreAtStart;
    const isChecked = AppUI.getChecked("enableAvatarMode", true);
    if (!isStillOwned()) return;
    const videoContainer = AppUI.getElement("video-preview-container");
    if (!isStillOwned()) return;
    const classMethod = isChecked ? "add" : "remove";
    try {
        const classList = videoContainer?.classList;
        if (!isStillOwned()) return;
        const mutate = classList ? classList[classMethod] : null;
        if (!isStillOwned()) return;
        if (classList && typeof mutate === "function") {
            mutate.call(classList, "avatar-mode");
        }
    } catch {
        // Partial or hostile DOM nodes may throw on classList access or mutation.
    }
}

// --- Expose Public HTML Interface on Global Window Scope ---
// Top-level functions are already properties of window; the consts aren't.
Object.assign(window, { AppState, AppUI });
