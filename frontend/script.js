// @ts-check
/**
 * Global application state and UI coordinator for the Gemini Realtime Demo web application.
 * Manages WebSocket connections, media devices (camera/mic/screen), settings persistence,
 * tool/function calling declarations, and secure DOM manipulations.
 */

/* global GeminiLiveAPI, LiveAudioOutputManager, LiveVideoOutputManager, LiveAudioInputManager,
   MicLevelMeter, LiveVideoManager, LiveScreenManager, getAvatarVideoElement, canReadCanvas, parseIntervalMs,
   AUDIO_INTERVAL_MS, VIDEO_INTERVAL_MS, errorReason, TRANSLATION_MODEL, NATIVE_AUDIO_MODEL -- from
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
 *     softDisabled?: boolean,
 *     textDirection?: string,
 *     options?: Iterable<{value: string}>,
 *     updateComplete?: Promise<unknown>,
 *     readOnly?: boolean,
 *     supportingText?: string,
 *     formResetCallback: () => void,
 * }} FormControl
 */

const AppUI = {
    getElement(id) {
        return document.getElementById(id);
    },
    /** @returns {FormControl | null} */
    getControl(id) {
        return /** @type {FormControl | null} */ (document.getElementById(id));
    },
    /** True if the element is hidden or missing. */
    isHidden(id) {
        const el = this.getElement(id);
        return el ? el.hidden : true;
    },
    setHidden(id, hidden) {
        const el = this.getElement(id);
        if (el) el.hidden = hidden;
    },
    setDisabled(id, disabled) {
        const el = this.getControl(id);
        if (el) el.disabled = disabled;
    },
    /** Disables a Material button, which ignores clicks but keeps the keyboard focus. */
    setSoftDisabled(id, disabled) {
        const el = this.getControl(id);
        if (el) el.softDisabled = disabled;
    },
    /** The same for a native button, whose click handler has to ignore the clicks. */
    setAriaDisabled(id, disabled) {
        const el = this.getElement(id);
        if (el) el.setAttribute("aria-disabled", String(disabled));
    },
    /** Shows one element in place of another, which passes on the keyboard focus if it has it. */
    swap(hideId, showId) {
        this.setHidden(showId, false);
        this.passFocus(hideId, showId);
        this.setHidden(hideId, true);
    },
    /** Hiding the focused element would send the next Tab to the top of the page. */
    passFocus(fromId, toId) {
        const from = this.getElement(fromId);
        const to = this.getElement(toId);
        if (!from || !to || !from.contains(document.activeElement)) return;
        /** @type {HTMLElement} */ (to.querySelector("md-filled-icon-button") || to).focus();
    },
    /**
     * Disables a Material select or text field and says so in aria-disabled,
     * which axe reads (it doesn't count a custom element's `disabled`), so the
     * dimmed label of an inactive one isn't reported as low contrast.
     */
    setSelectDisabled(id, disabled) {
        const el = this.getControl(id);
        if (!el) return;
        el.disabled = disabled;
        el.setAttribute("aria-disabled", String(disabled));
    },
    setText(id, text) {
        const el = this.getElement(id);
        if (el) el.textContent = text; // Secure against XSS
    },
    getValue(id, fallback = "") {
        const el = this.getControl(id);
        return el ? el.value : fallback;
    },
    getChecked(id, fallback = false) {
        const el = this.getControl(id);
        return el ? el.checked : fallback;
    },
    showModal(message) {
        const dialog = /** @type {(HTMLElement & {show?: () => void}) | null} */ (
            this.getElement("dialog")
        );
        const dialogMessage = this.getElement("dialogMessage");
        if (dialogMessage) {
            dialogMessage.textContent = message; // Secure against XSS
        }
        if (dialog && typeof dialog.show === "function") {
            dialog.ariaLabel = message; // The focus goes to OK, so screen readers would read only that.
            dialog.show();
        }
    },
    setButtonWithIcon(id, iconName, text) {
        const button = this.getElement(id);
        if (!button) return;
        button.replaceChildren(); // Safe DOM construction
        if (iconName) {
            const span = document.createElement("span");
            span.className = "material-icons";
            span.setAttribute("aria-hidden", "true"); // The ligature name isn't a label.
            span.translate = false; // Translated, it names no icon and shows as text.
            span.textContent = iconName;
            button.appendChild(span);
        }
        button.appendChild(document.createTextNode(" " + text));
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
    avatarWasMuted: false, // The avatar player's own mute, restored after a voice recording
    userTurnActive: false, // Between "Start speaking" and "Done speaking"
    wsAudioStreamActive: false, // WebSocket mic capture started on the current connection
    /** @type {(() => void) | null} */
    cancelRecording: null, // Stops the voice recording in progress, if any
    recordingAttempt: 0, // Advanced by each Record click and by closing the dialog
    turnStarting: false, // "Start speaking" is waiting for the microphone
    turnAttempt: 0, // Advanced by each "Start speaking" wait, mic stop/switch, resume, or session end
    /** @type {string | null} */
    preferredTransport: null, // The transport the user last picked
    /** @type {{location: string, environment: string} | null} */
    conversationEndpoint: null, // What the user had before picking a model that isn't served there
    webRtcBlocked: false, // WebRTC couldn't connect on this network, so Connect doesn't wait for it again
    recordingStartTime: 0, // performance.now() when the voice recording started
    // Advanced by each choice of that kind, so a slow read that a later choice
    // superseded is dropped rather than applied when it finishes.
    avatarAttempt: 0, // Avatar file, sample image or stock avatar
    voiceAttempt: 0, // Voice file, recorded take or voice picked from the dropdown
    fcAttempt: 0, // Function declarations file or Remove
    /** @type {Record<string, string>} */
    pickedDevices: {}, // The device ID last picked in each of DEVICE_MENUS, on this visit or an earlier one
    deviceListAttempt: 0, // Device-list refresh (page load, device change, mic or camera grant)
    micAttempt: 0, // Microphone start, switch, stop, or session end
    videoAttempt: 0, // Camera/screen capture start, switch, stop, track end, or session end
    settingNoteShown: false, // The chat has said when changed settings apply, in this session
};

// --- Manager Callbacks ---
function initApplicationManagers() {
    AppState.geminiLiveApi.onErrorMessage = (message) => {
        const turnLost = isTurnUnfinished();
        endSession();
        newErrorMessage(message);
        if (turnLost && connectContinues()) sayTurnLost();
        sayConnectContinues();
        AppUI.showModal(message);
    };

    AppState.geminiLiveApi.onIdleTimeout = (message) => {
        endSession();
        newSystemMessage(message);
        sayConnectContinues();
        AppUI.showModal(message);
    };
    // Using the page counts as activity for the idle timeout. Capture, so
    // controls that stop propagation still count.
    for (const type of ["pointerdown", "keydown", "wheel"]) {
        document.addEventListener(type, () => AppState.geminiLiveApi.noteActivity(), {
            capture: true,
            passive: true,
        });
    }

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            if (wakeLock) keepScreenOn(); // The browser dropped it when the page was hidden.
        } else if (AppUI.isHidden("disconnected")) {
            // A phone can drop a page in the background without any further event. Only during a session:
            // when a page is left, this event comes last, and Firefox has ended the session by then.
            saveChatLogOnLeaving();
        }
    });

    // Until the WebSocket is open, nothing else tells the server that the page has gone.
    window.addEventListener("pagehide", () => {
        if (AppUI.isHidden("connecting")) return;
        saveChatLogOnLeaving(); // An iPhone has sent no event yet, and its "visibilitychange" finds no session.
        AppState.geminiLiveApi.abandonSession(AppState.geminiLiveApi.sessionId);
        endSession(); // The browser can show this page again, on Back.
    });

    AppState.geminiLiveApi.onReceiveResponse = handleReceiveResponse;
    AppState.geminiLiveApi.onTransportFallback = (reconnectFrom) => {
        AppUI.setText("active-transport", "WebSocket");
        AppUI.setText("webrtc-state", "n/a");
        if (reconnectFrom === undefined) {
            AppState.liveVideoOutputManager.initMediaSource();
            newSystemMessage("This endpoint didn't accept WebRTC, so media uses the WebSocket.");
        } else {
            AppState.webRtcBlocked = true;
            const missed = reconnectFrom ? "didn't hear what you said meanwhile" : "doesn't know what you said so far";
            newSystemMessage(
                "WebRTC couldn't connect; UDP may be blocked on this network. " +
                `Reconnecting with media over the WebSocket... The model ${missed}.`
            );
            handleSessionResumptionReconnect(reconnectFrom);
        }
        // On a resume, input that was on went over the peer connection, which
        // is closed now (with the WebRTC mic). Send it over the WebSocket.
        if (isMicOn()) startAudioInput();
        AppState.liveVideoManager.startSendingFrames();
        AppState.liveScreenManager.startSendingFrames();
    };
    AppState.geminiLiveApi.onSlowUpload = (files) => {
        newPassingMessage(`The connection is slow: still sending the ${files.join(" and the ")}...`);
    };
    AppState.geminiLiveApi.onReconnectNeeded = (closeCode) => {
        const causes = {
            1001: "The server restarted.",
            1006: "Lost the connection to the server.",
            4014: "The server lost its connection to the Live API.",
        };
        newSystemMessage(`${causes[closeCode]} Resuming the session...`);
        sayLostOnResume();
        handleSessionResumptionReconnect();
    };

    const showAutoplayBlocked = () => {
        AppUI.showModal(
            "The browser blocked audio and video playback. Press play on the avatar video to start it."
        );
    };
    AppState.liveVideoOutputManager.onAutoplayBlocked = showAutoplayBlocked;
    AppState.liveVideoOutputManager.onPlaybackError = (message) => newErrorMessage(message);
    AppState.liveVideoOutputManager.onRecordingLimit = (message) => newSystemMessage(message);
    AppState.liveVideoOutputManager.onSlowConnection = (message) => newSystemMessage(message);
    AppState.liveAudioOutputManager.onPlayerError = (message) => {
        if (AppUI.isHidden("disconnected")) newErrorMessage(message);
    };
    AppState.geminiLiveApi.webRtcManager.onAutoplayBlocked = showAutoplayBlocked;

    const micLevelBar = AppUI.getElement("micLevelBar");
    AppState.micLevelMeter.onLevel = (level) => {
        if (micLevelBar) micLevelBar.style.transform = `scaleY(${level.toFixed(3)})`;
    };

    AppState.liveAudioInputManager.onNewAudioRecordingChunk = (audioData) => {
        if (AppState.geminiLiveApi.isSetupComplete && !isWebRtcTransport()) {
            AppState.wsAudioStreamActive = true;
        }
        AppState.geminiLiveApi.sendAudioMessage(audioData);
    };

    const videoElement = AppState.liveVideoManager.previewVideoElement;
    // Covers both camera and screen sharing, which share this element.
    videoElement.addEventListener("loadedmetadata", () => AppUI.setHidden("previewPlaceholder", true));
    videoElement.addEventListener("emptied", () => AppUI.setHidden("previewPlaceholder", false));

    // The layout depends on the avatar's shape. A resume empties the video for a
    // moment, so the last shape stays until there is a new one.
    const avatarVideo = /** @type {HTMLVideoElement | null} */ (AppUI.getElement("video_player"));
    avatarVideo?.addEventListener("resize", () => {
        const { videoWidth, videoHeight } = avatarVideo;
        if (videoWidth) {
            AppUI.getElement("video-preview-container")?.classList.toggle("landscape", videoWidth > videoHeight);
        }
    });

    AppState.liveVideoManager.onNewFrame = (b64Image) => {
        AppState.geminiLiveApi.sendImageMessage(b64Image);
    };

    AppState.liveScreenManager.onNewFrame = (b64Image) => {
        AppState.geminiLiveApi.sendImageMessage(b64Image);
    };

    const sayFramesBlocked = () => {
        newPassingMessage(`The model can't see your camera or screen yet: ${CANVAS_BLOCKED_MESSAGE}`);
    };
    AppState.liveVideoManager.onFramesBlocked = sayFramesBlocked;
    AppState.liveScreenManager.onFramesBlocked = sayFramesBlocked;

    const isSendingFrame = () => Boolean(AppState.geminiLiveApi.frameInFlight);
    AppState.liveVideoManager.isSendingFrame = isSendingFrame;
    AppState.liveScreenManager.isSendingFrame = isSendingFrame;
    AppState.geminiLiveApi.onFrameReceived = () => {
        AppState.liveVideoManager.sendDueFrame();
        AppState.liveScreenManager.sendDueFrame();
    };

    AppState.liveAudioInputManager.onMicrophoneEnded = () => microphoneEnded();
    AppState.liveAudioInputManager.onMicrophoneFailed = () => microphoneEnded(MIC_FAILED_MESSAGE);
    AppState.geminiLiveApi.webRtcManager.onMicrophoneEnded = () => microphoneEnded();
    AppState.liveVideoManager.onEnded = (track) => {
        stopSendingVideoTrack(track);
        showCameraState(false);
        showDeviceEnded(CAMERA_ENDED_MESSAGE, MIC_ENDED_MESSAGE);
    };
    // The user ended the share with the browser's "Stop sharing" button.
    AppState.liveScreenManager.onEnded = (track) => {
        stopSendingVideoTrack(track);
        showScreenState(false);
    };
}

initApplicationManagers();

// --- Settings Persistence ---
// Fields restored on reload, kept in localStorage (not cookies, which went to
// the server with every request) for new tabs, and in the tab for its own
// reload: another tab may have other settings, and the resumption handle needs
// the ones it was made with. Every setting in the sidebar except the
// resumption handle and the uploads, which only this tab remembers, like the
// chat (keepInTab), and the speaker, which is in DEVICE_MENUS.
const PERSISTED_FIELDS = [
    "transportMode",
    "location",
    "envApiHost",
    "liveApiModel",
    "voiceName",
    "voiceLocale",
    "systemInstructions",
    "toolBehavior",
    "fcScheduling",
    "s2stTargetLanguage",
    "translatorLanguage",
    "translatorVoice",
    "audioInterval",
    "videoInterval",
    "audioBitrate",
    "videoBitrate",
    "startSensitivity",
    "endSensitivity",
    "endPause",
];
const PERSISTED_CHECKBOXES = [
    "enableGoogleSearch",
    "enableAvatarMode",
    "inputTranscript",
    "outputTranscript",
    "saveAvatarVideo",
    "enableS2ST",
    "echoTargetLanguage",
    "resumption",
    "contextCompression",
    "disableInterruption",
    "disableDetection",
    "proactiveVideo",
    "affectiveDialog",
];
// Remembered as AppState.pickedDevices: the browser lists the devices later, and
// the picked one may be gone by then.
const DEVICE_MENUS = ["audioSource", "cameraSource", "speaker"];
// With "?mock" the settings and the conversation are kept apart, so a look at
// the mock leaves those for the real endpoints as they were.
const KEY_SUFFIX = isMockAsked() ? "-mock" : "";
const SETTINGS_KEY = `liveapi-demo-settings${KEY_SUFFIX}`;
const HANDLE_KEY = `liveapi-demo-handle${KEY_SUFFIX}`;
const CHAT_KEY = `liveapi-demo-chat${KEY_SUFFIX}`;
const TOOLS_KEY = "liveapi-demo-tools";
const AVATAR_KEY = "liveapi-demo-avatar";
const VOICE_KEY = "liveapi-demo-voice";
const UPLOADS_LOST_KEY = "liveapi-demo-uploads-lost";
// How much of the chat a reload keeps; the uploads need most of the space.
const KEPT_CHAT_LINES = 500;

function loadSavedSettings() {
    let saved = {};
    try {
        saved = JSON.parse(keptInTab(SETTINGS_KEY) || (localStorage.getItem(SETTINGS_KEY) ?? "{}"));
    } catch {
        // Corrupt, or storage is blocked; start from the page defaults.
    }
    // One-time migration from the cookies earlier versions used.
    for (const id of ["systemInstructions", "location"]) {
        const match = document.cookie.match(new RegExp(`(?:^|;\\s*)CookieJar_${id}=([^;]*)`));
        if (match) {
            try {
                if (saved[id] === undefined) saved[id] = decodeURIComponent(match[1]);
            } catch {
                // Not percent-encoded by us (any app on this host can set it); drop it.
            }
            document.cookie = `CookieJar_${id}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
        }
    }
    // Earlier versions had the voices in lowercase, not as the Live API's documentation writes them.
    if (typeof saved.voiceName === "string") {
        saved.voiceName = saved.voiceName.replace(/^./, (letter) => letter.toUpperCase());
    }
    // Earlier defaults, saved whether or not the user had picked them: 200 before settings had a version,
    // and 400 up to version 2.
    if (!saved.version && saved.audioInterval === "200") delete saved.audioInterval;
    if (!(saved.version >= 3) && saved.videoInterval === "400") delete saved.videoInterval;
    return saved;
}

function saveSettings() {
    const settings = { version: 3 };
    for (const id of PERSISTED_FIELDS) {
        const element = AppUI.getControl(id);
        if (element) settings[id] = element.value;
    }
    for (const id of PERSISTED_CHECKBOXES) {
        const element = AppUI.getControl(id);
        if (element) settings[id] = element.checked;
    }
    settings.responseModality = getSelectedResponseModality();
    settings.devices = AppState.pickedDevices;
    // Kept apart from transportMode, which a WebSocket-only environment overrides.
    if (AppState.preferredTransport) settings.preferredTransport = AppState.preferredTransport;
    if (AppState.conversationEndpoint) settings.conversationEndpoint = AppState.conversationEndpoint;
    const json = JSON.stringify(settings);
    // A reload changes nothing, so new tabs still get what another tab saved since.
    if (json === keptInTab(SETTINGS_KEY)) return;
    keepInTab(SETTINGS_KEY, json);
    try {
        localStorage.setItem(SETTINGS_KEY, json);
    } catch (error) {
        console.warn("Could not save settings:", error);
    }
}

async function restoreSettings() {
    const saved = loadSavedSettings();
    AppState.pickedDevices = saved.devices ?? {}; // Before the first device list arrives.
    await Promise.all(
        ["md-outlined-select", "md-outlined-text-field", "md-checkbox", "md-radio"].map((name) =>
            customElements.whenDefined(name)
        )
    );
    for (const id of PERSISTED_CHECKBOXES) {
        const element = AppUI.getControl(id);
        if (!element) continue;
        if (typeof saved[id] === "boolean") element.checked = saved[id];
        element.addEventListener("change", saveSettings);
    }
    const radios = [...getResponseModalityRadios()];
    // An unknown saved value would leave every radio unchecked.
    const restoreModality = radios.some((radio) => radio.value === saved.responseModality);
    for (const radio of radios) {
        if (restoreModality) radio.checked = radio.value === saved.responseModality;
        radio.addEventListener("change", saveSettings);
        radio.addEventListener("change", syncOutputSettings);
    }
    toggleAvatarMode(); // Apply the restored avatar-mode layout.
    for (const id of PERSISTED_FIELDS) {
        const element = AppUI.getControl(id);
        if (!element) continue;
        await element.updateComplete;
        const value = saved[id];
        // Skip choices the page no longer offers, e.g. a retired model.
        if (typeof value === "string" && offersValue(element, value)) {
            element.value = value;
        }
        element.addEventListener("input", saveSettings);
        element.addEventListener("change", saveSettings);
    }
    for (const id of DEVICE_MENUS) {
        AppUI.getControl(id)?.addEventListener("change", () => {
            AppState.pickedDevices[id] = AppUI.getValue(id);
            saveSettings();
        });
    }
    // Saved while it was being typed, a number can be out of range.
    showIntervalUsed(AppUI.getControl("audioInterval"), AUDIO_INTERVAL_MS);
    showIntervalUsed(AppUI.getControl("videoInterval"), VIDEO_INTERVAL_MS);
    showIntervalUsed(AppUI.getControl("endPause"), END_PAUSE_MS);
    settingsReplaced(saved.preferredTransport, saved.conversationEndpoint);
    restoreHandle();
    // Not before the log is back, or leaving would save an empty one over it. Not on pagehide:
    // by then Firefox has closed the WebSocket, and the chat says that the server ended the session.
    window.addEventListener("beforeunload", saveChatLogOnLeaving);
    restoreFunctionDeclarations();
    restoreAvatarImage();
    restoreBrandedVoice();
    matchTextDirection("text-message"); // The browser puts a draft back too.
    await setUpMessageBox();
}

/**
 * Updates what depends on the settings after all of them were set at once: no
 * change event fires for a value set by this script, or by the browser itself
 * (Firefox on a reload, Chrome on Back).
 * @param {unknown} [preferred] The transport the user last picked, if known.
 * @param {typeof AppState.conversationEndpoint} [conversationEndpoint]
 */
function settingsReplaced(preferred, conversationEndpoint = null) {
    toggleAvatarMode();
    toggleSchedulingDisable();
    syncDetectionSettings();
    matchTextDirection("systemInstructions");
    // The default or restored transport counts as the user's choice, so leaving
    // a WebSocket-only environment returns to it without a change event.
    const transportSelect = AppUI.getControl("transportMode");
    if (transportSelect) {
        AppState.preferredTransport =
            typeof preferred === "string" && offersValue(transportSelect, preferred)
                ? preferred
                : transportSelect.value;
    }
    AppState.conversationEndpoint = conversationEndpoint;
    pickMockIfAsked();
    syncWithModel();
    const restoredEnv = AppUI.getValue("envApiHost");
    if (isWebSocketOnlyEnvironment(restoredEnv)) {
        syncTransportForEnvironment(restoredEnv);
    }
    saveSettings();
}

/**
 * Keeps `value` over a reload in sessionStorage, which other tabs don't see.
 * Browsers allow about 5 million characters in all. That holds every upload,
 * except that an avatar image can still be over 2 MB once scaled.
 */
function keepInTab(key, value) {
    try {
        sessionStorage.setItem(key, ""); // If the new value doesn't fit, the old one mustn't come back.
        sessionStorage.setItem(key, value);
    } catch (error) {
        console.warn(`Could not save ${key}:`, error);
    }
}

function keptInTab(key) {
    try {
        return sessionStorage.getItem(key) ?? "";
    } catch {
        return ""; // Storage is blocked.
    }
}

/**
 * Remembers the resumption handle field, so a page that is reloaded during a
 * session (or that a phone dropped in the background) can continue the
 * conversation. Only Disconnect forgets it. The chat log goes with it.
 */
function saveHandle() {
    keepInTab(HANDLE_KEY, AppUI.getValue("handle"));
    saveChatLog();
}

/**
 * Remembers the chat log for as long as the handle that continues the conversation.
 * @param {{kind: string, text: string}[]} [more] Lines to add to it.
 */
function saveChatLog(more = []) {
    const lines = [...document.querySelectorAll("#text-chat > .chat-line:not([data-passing])")]
        .slice(-KEPT_CHAT_LINES)
        .map((line) => ({
            kind: line.className.replace("chat-line chat-", ""),
            text: line.textContent,
            lang: line.querySelector("bdi")?.lang,
            links: [.../** @type {NodeListOf<HTMLAnchorElement>} */ (line.querySelectorAll("a[target]"))]
                .map((link) => [link.href, link.textContent]),
        }));
    keepInTab(CHAT_KEY, keptInTab(HANDLE_KEY) ? JSON.stringify([...lines, ...more]) : "");
}

/**
 * For the lines since the last handle. If leaving cuts off a turn, the log also
 * gets a line about it, which only the reloaded page shows: the user can still stay,
 * or come back to a page that was only hidden.
 */
function saveChatLogOnLeaving() {
    saveChatLog(isTurnUnfinished() && connectContinues() ? [{ kind: "system", text: TURN_LOST_MESSAGE }] : []);
}

function restoreChatLog() {
    const textChat = AppUI.getElement("text-chat");
    if (!textChat) return;
    textChat.hidden = true; // Adding a line measures the chat, which takes ~1 s for 500 shown ones.
    for (const { kind, text, lang, links } of JSON.parse(keptInTab(CHAT_KEY) || "[]")) {
        if (kind === "user" || kind === "model") {
            const stream = kind === "user" ? "input" : "output";
            newTranscriptLine(stream, lang).append(text.slice(TRANSCRIPT_LABELS[stream].length));
        } else if (links?.length) {
            addLinksToChat(text.slice(0, text.indexOf(": ") + 2), links);
        } else {
            addMessageToChat(text, kind);
        }
    }
    textChat.hidden = false;
    textChat.scrollTop = textChat.scrollHeight;
}

function restoreHandle() {
    const handle = keptInTab(HANDLE_KEY);
    const input = AppUI.getControl("handle");
    if (!handle || !input) return;
    input.value = handle;
    restoreChatLog();
    sayConnectContinues();
    const lost = keptInTab(UPLOADS_LOST_KEY);
    if (lost) {
        newPassingMessage(
            `A reload doesn't keep your ${lost}: choose again before you connect, or the session uses the defaults.`
        );
    }
}

/** Remembers which uploads this session uses that didn't fit in sessionStorage. */
function saveUploadsLost() {
    const lost = [];
    if (AppState.customAvatar.image && !keptInTab(AVATAR_KEY)) lost.push("avatar image");
    if (AppState.customVoiceBase64 && !keptInTab(VOICE_KEY)) lost.push("branded voice");
    if (AppState.functionCallDefinition && !keptInTab(TOOLS_KEY)) lost.push("function declarations");
    keepInTab(UPLOADS_LOST_KEY, lost.join(" and "));
}

/** Whether the next Connect continues a conversation. */
function connectContinues() {
    return AppUI.getChecked("resumption") && AppUI.getValue("handle") !== "" && !isTranslationModelPicked();
}

/** A session that can resume writes its own handles to the field, over anything entered there. */
function setHandleReadOnly(readOnly) {
    const input = AppUI.getControl("handle");
    if (!input) return;
    input.readOnly = readOnly;
    input.supportingText = readOnly ? "Set by this session. Disconnect to enter another." : "";
}

/** Says in the chat that the next Connect continues a conversation, if it does. */
function sayConnectContinues() {
    if (!connectContinues()) return;
    newPassingMessage(
        "Connect will continue your last conversation. To start a new one, first clear Resumption Handle in " +
        "Advanced Settings."
    );
}

/** Puts every remembered setting back to its default in index.html. */
function resetSettings() {
    if (!confirm("Reset all settings to their defaults? This also clears the system instructions.")) return;
    for (const id of [...PERSISTED_CHECKBOXES, ...PERSISTED_FIELDS, ...DEVICE_MENUS]) {
        AppUI.getControl(id)?.formResetCallback();
    }
    for (const radio of getResponseModalityRadios()) radio.formResetCallback();
    AppState.pickedDevices = {};
    refreshDeviceLists(); // Shows the first device in the menus just cleared.
    settingsReplaced();
}

// Controls in the sidebar that act during a session, or say themselves when they apply.
const NOT_FOR_NEXT_CONNECTION = new Set([
    "enableAvatarMode",
    "speaker",
    "audioInterval",
    "videoInterval",
    "handle",
    "audioFileInput",
    "fcFileInput",
    "avatarFileInput",
]);

function settingChanged({ target }) {
    if (target.id === "systemInstructions" && AppState.geminiLiveApi.updateSystemInstructions(target.value)) {
        newSystemMessage("Sent the new system instructions to the model.");
    } else if (!NOT_FOR_NEXT_CONNECTION.has(target.id)) {
        noteNextConnection();
    }
}

/** Says, once in a session, that it doesn't use a setting changed since Connect. */
function noteNextConnection() {
    if (AppState.settingNoteShown || !AppUI.isHidden("disconnected")) return;
    AppState.settingNoteShown = true;
    newSystemMessage(
        "That setting applies from the next connection: a session keeps the settings it was connected with."
    );
}

/**
 * True if `element` accepts `value`: any value for a text field, a listed one for a select.
 * @param {FormControl} element
 * @param {string} value
 */
function offersValue(element, value) {
    return !element.options || [...element.options].some((option) => option.value === value);
}

// Plain http from another machine (the server run with --host=0.0.0.0 and
// opened at its LAN address) isn't a secure context: browsers hide the
// microphone, camera and screen APIs and the AudioWorklet that plays audio.
const INSECURE_PAGE_REASON = "browsers allow it only on pages opened over HTTPS or at http://localhost";
const INSECURE_PAGE_MESSAGE =
    "This page was opened over plain http from another machine, so the browser blocks the microphone, " +
    "camera, screen sharing, and audio playback. Open it over HTTPS, or at http://localhost on the " +
    "server's machine (for example through ssh -L 8080:localhost:8080 <server>).";

// --- Page Load Event Initialization ---
// Not on load, which waits for the fonts: on a slow network the page looks ready
// long before, and clicks did nothing. Browsers have put form values back by now.
window.addEventListener("DOMContentLoaded", () => {
    console.log("Hello Gemini Realtime Demo!");

    if (window.isSecureContext === false) {
        customElements.whenDefined("md-dialog").then(() => AppUI.showModal(INSECURE_PAGE_MESSAGE));
    }

    // By now the script has run or failed; styles.css hides the controls without it.
    if (!customElements.get("md-filled-button")) {
        addMessageToChat("The page's controls couldn't be loaded. Reload the page to try again.", "error");
    }

    initDOMEventListeners();
    keepChatAtBottom();
    fillTranslatorLanguages();
    fillVoices();
    fillVoiceLocales();
    restoreSettings();
    refreshDeviceLists();
    if (navigator.mediaDevices) {
        navigator.mediaDevices.addEventListener("devicechange", refreshDeviceLists);
        // Phone browsers mostly can't share a screen.
        AppUI.setHidden("screenBtn", !navigator.mediaDevices.getDisplayMedia);
    }
    toggleAvatarMode();
    AppUI.getElement("page-loading")?.remove();
});

/** The file inputs behind the upload buttons. @type {Record<string, string>} */
const UPLOAD_INPUTS = {
    audioUploadBtn: "audioFileInput",
    fcUploadBtn: "fcFileInput",
    avatarUploadBtn: "avatarFileInput",
};

/**
 * Lets the user drop a file on an upload button. Files dropped elsewhere are
 * refused: Firefox would show them in place of the page.
 * @param {DragEvent} event - "dragover" or "drop".
 */
function handleFileDrag(event) {
    const { dataTransfer } = event;
    if (!dataTransfer?.types.includes("Files")) return; // Text can go into the message box.
    event.preventDefault();
    const inputId = event
        .composedPath()
        .map((node) => UPLOAD_INPUTS[/** @type {Element} */ (node).id])
        .find(Boolean);
    dataTransfer.dropEffect = inputId ? "copy" : "none";
    if (event.type !== "drop" || !inputId) return;
    const input = /** @type {HTMLInputElement} */ (AppUI.getElement(inputId));
    input.files = dataTransfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
}

// --- DOM Event Listeners Setup ---
function initDOMEventListeners() {
    // index.html has no inline on* handlers: the Content-Security-Policy
    // (backend/main.py) blocks them.
    const clickToOpen = (inputId) => () => AppUI.getElement(inputId)?.click();
    /** @type {[string, string, (event: any) => void][]} */
    const listeners = [
        ["#cameraSource", "change", newCameraSelected],
        ["#audioSource", "change", newMicSelected],
        ["#speaker", "change", useSelectedSpeaker],
        ["#micBtn md-filled-icon-button", "click", micBtnClick],
        ["#micOffBtn md-filled-icon-button", "click", micOffBtnClick],
        ["#cameraBtn md-filled-icon-button", "click", cameraBtnClick],
        ["#cameraOffBtn md-filled-icon-button", "click", cameraOffBtnClick],
        ["#turnBtn", "click", turnBtnClick],
        ["#screenBtn md-filled-icon-button", "click", screenShareBtnClick],
        ["#stopScreenBtn md-filled-icon-button", "click", stopScreenBtnClick],
        ["#sendMessageBtn", "click", newUserMessage],
        ["#saveChatBtn", "click", saveChat],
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
        ["#audioInterval", "change", (event) => showIntervalUsed(event.target, AUDIO_INTERVAL_MS)],
        ["#videoInterval", "change", (event) => showIntervalUsed(event.target, VIDEO_INTERVAL_MS)],
        ["#endPause", "change", (event) => showIntervalUsed(event.target, END_PAUSE_MS)],
        ["#enableS2ST", "change", syncLanguageMenus],
        ["#disableDetection", "change", syncDetectionSettings],
        ["#resetSettingsBtn", "click", resetSettings],
        ["#dialog", "close", clearAnnouncer],
        ["#dialog", "closed", sayAnnouncedSoon],
        [".right-sidebar", "change", settingChanged],
        ["#handle", "input", saveHandle],
        ["#text-message", "input", () => matchTextDirection("text-message")],
        ["#systemInstructions", "input", () => matchTextDirection("systemInstructions")],
    ];
    for (const [selector, type, handler] of listeners) {
        const element = document.querySelector(selector);
        if (element) {
            element.addEventListener(type, handler);
        } else {
            console.warn(`No element for ${selector}`);
        }
    }

    const audioFileInput = AppUI.getElement("audioFileInput");
    if (audioFileInput) {
        audioFileInput.addEventListener("change", handleAudioFileInputChange);
    }

    const fcFileInput = AppUI.getElement("fcFileInput");
    if (fcFileInput) {
        fcFileInput.addEventListener("change", handleFcFileInputChange);
    }

    const avatarFileInput = AppUI.getElement("avatarFileInput");
    if (avatarFileInput) {
        avatarFileInput.addEventListener("change", handleAvatarFileInputChange);
    }

    document.addEventListener("dragover", handleFileDrag);
    document.addEventListener("drop", handleFileDrag);

    const createVoiceBtn = AppUI.getElement("createVoiceBtn");
    if (createVoiceBtn) {
        createVoiceBtn.addEventListener("click", openModal);
    }

    const closeModalBtn = AppUI.getElement("closeModalBtn");
    if (closeModalBtn) {
        closeModalBtn.addEventListener("click", closeModal);
    }

    const brandedVoiceModal = AppUI.getElement("brandedVoiceModal");
    if (brandedVoiceModal) {
        // A click on the backdrop closes the dialog only if the press and the
        // release were both on it: a drag between the dialog and the backdrop
        // (selecting the voice name, say) sends its click to their common
        // ancestor, the backdrop, and must not cancel a recording.
        let pressOnBackdrop = false;
        let releaseOnBackdrop = false;
        brandedVoiceModal.addEventListener("pointerdown", (event) => {
            pressOnBackdrop = event.target === brandedVoiceModal;
        });
        brandedVoiceModal.addEventListener("pointerup", (event) => {
            releaseOnBackdrop = event.target === brandedVoiceModal;
        });
        brandedVoiceModal.addEventListener("click", (event) => {
            const close = event.target === brandedVoiceModal && pressOnBackdrop && releaseOnBackdrop;
            pressOnBackdrop = releaseOnBackdrop = false;
            if (close) closeModal();
        });
        // Escape in the message dialog on top of it doesn't reach here.
        brandedVoiceModal.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                closeModal();
            }
        });
    }

    const recordButton = AppUI.getElement("recordButton");
    if (recordButton) {
        recordButton.addEventListener("click", handleRecordClick);
    }

    const voiceDropdown = AppUI.getElement("voice-dropdown");
    if (voiceDropdown) {
        voiceDropdown.addEventListener("change", () => {
            AppState.voiceAttempt++; // A voice file still being read doesn't replace this choice.
            selectBrandedVoice();
        });
    }

    const envSelect = AppUI.getControl("envApiHost");
    if (envSelect) {
        envSelect.addEventListener("change", handleEnvironmentChange);
    }

    const modelSelect = AppUI.getControl("liveApiModel");
    if (modelSelect) {
        modelSelect.addEventListener("change", syncWithModel);
    }

    const transportSelect = AppUI.getControl("transportMode");
    if (transportSelect) {
        transportSelect.addEventListener("change", () => {
            AppState.preferredTransport = transportSelect.value;
            AppState.webRtcBlocked = false;
        });
        // Picking WebRTC when the menu already shows it fires no change event.
        transportSelect.addEventListener("close-menu", (event) => {
            const { reason } = /** @type {CustomEvent} */ (event).detail;
            if (reason.key !== "Escape") AppState.webRtcBlocked = false;
        });
    }
    // Perhaps on another network.
    window.addEventListener("online", () => {
        AppState.webRtcBlocked = false;
        AppState.geminiLiveApi.checkConnection();
    });

    const textMessage = AppUI.getControl("text-message");
    if (textMessage) {
        textMessage.addEventListener("keydown", (event) => {
            // Enter also confirms a word in an input method (Japanese, Chinese...).
            // Safari ends the composition before that keydown, so isComposing is
            // false there and only keyCode 229 tells: https://webkit.org/b/165004
            const composing = event.isComposing || event.keyCode === 229;
            if (event.key === "Enter" && !event.shiftKey && !composing) {
                event.preventDefault();
                newUserMessage();
            }
        });
    }

    initMetricsDisclosure();
    initShortcuts();
    if (/Firefox\//.test(navigator.userAgent)) document.querySelectorAll("md-outlined-select").forEach(describeByValue);
    document.querySelectorAll("md-outlined-select[translate=no]").forEach(keepOptionNames);
}

/** Opens or closes the metrics panel and tells assistive technology which. */
function setMetricsOpen(open) {
    AppUI.getElement("metrics-panel")?.classList[open ? "add" : "remove"]("open");
    AppUI.getElement("metrics-icon")?.setAttribute("aria-expanded", String(open));
}

/**
 * The 📊 icon is a disclosure button: click, Enter or Space toggles the panel
 * (hover still previews it), Escape closes it, and so does moving focus away.
 */
function initMetricsDisclosure() {
    const icon = AppUI.getElement("metrics-icon");
    const panel = AppUI.getElement("metrics-panel");
    const container = icon?.parentElement;
    if (!icon || !panel || !container) return;
    const toggle = () => setMetricsOpen(!panel.classList.contains("open"));
    icon.addEventListener("click", toggle);
    icon.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault(); // Space would scroll the page.
            toggle();
        }
    });
    container.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && panel.classList.contains("open")) {
            event.preventDefault();
            setMetricsOpen(false);
            icon.focus();
        }
    });
    // The panel is focusable (tabindex -1), so selecting the session ID in it
    // keeps focus inside and the panel open.
    container.addEventListener("focusout", (event) => {
        if (!container.contains(/** @type {Node | null} */ (event.relatedTarget))) setMetricsOpen(false);
    });
}

/**
 * Ctrl+D turns the microphone on or off, as in Google Meet, and Ctrl+Shift+D is
 * "Start speaking" / "Done speaking". On a Mac it's Command: Ctrl+D deletes text.
 */
function initShortcuts() {
    const onMac = /^(Mac|iP)/.test(navigator.platform);
    /** @type {[string, string]} The tooltip's text and the aria-keyshortcuts value. */
    const mic = onMac ? ["⌘D", "Meta+D"] : ["Ctrl+D", "Control+D"];
    /** @type {[string, string]} */
    const turn = onMac ? ["⇧⌘D", "Meta+Shift+D"] : ["Ctrl+Shift+D", "Control+Shift+D"];
    showShortcut("micBtn", ...mic);
    showShortcut("micOffBtn", ...mic);
    showShortcut("turnBtnWrap", ...turn);
    // Capture, and stopped there: a focused Material menu would take the D as the first letter of an option.
    document.addEventListener("keydown", (event) => {
        const modifiers = onMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (modifiers && !event.altKey && isKeyD(event)) shortcutPressed(event);
    }, { capture: true });
}

/** Shows a shortcut in a button's tooltip, and gives it to the inner button: screen readers read that one. */
async function showShortcut(id, label, ariaKeys) {
    const button = shortcutButton(id);
    if (!button) return;
    button.title += ` (${label})`;
    await button.updateComplete;
    button.shadowRoot?.querySelector("button")?.setAttribute("aria-keyshortcuts", ariaKeys);
}

/** Firefox tells screen readers only a menu's label, so its choice becomes the description. Chrome would say it twice. */
async function describeByValue(select) {
    await select.updateComplete;
    select.shadowRoot?.querySelector("#field")?.setAttribute("aria-describedby", "label"); // The shown choice's ID.
}

/** Firefox's page translation ignores translate="no" on a custom element: what is inside needs it, too. */
async function keepOptionNames(select) {
    await select.updateComplete;
    const shown = select.shadowRoot?.querySelector("#label");
    for (const name of [shown, ...select.querySelectorAll("[slot=headline]")]) if (name) name.translate = false;
}

/** On a layout without Latin letters (Russian, Arabic...) the key's place counts, as for the browser's own shortcuts. */
function isKeyD({ key, code }) {
    return key.toLowerCase() === "d" || (code === "KeyD" && !/^[a-z]$/i.test(key));
}

/** @returns {FormControl | null | undefined} */
function shortcutButton(wrapperId) {
    return AppUI.getElement(wrapperId)?.querySelector("md-filled-icon-button, md-filled-tonal-button");
}

/** Clicks the button the shortcut is for. Without a session the keys stay the browser's (bookmarks). */
function shortcutPressed(event) {
    const id = event.shiftKey ? "turnBtnWrap" : isMicOn() ? "micBtn" : "micOffBtn";
    if (!AppUI.isHidden("disconnected") || AppUI.isHidden(id)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    shortcutButton(id)?.click(); // Ignored while the button is disabled.
    // The focus is elsewhere, so a screen reader wouldn't notice the change.
    if (!event.shiftKey) announce(isMicOn() ? "Microphone on" : "Microphone off");
}

// The server connects this one to its --common_bag_ws_port, where scripts/mock_live_api.py listens.
const MOCK_ENVIRONMENT = "autopush-common";

function isMockAsked() {
    return new URLSearchParams(window.location.search).has("mock");
}

/** Picks the mock Live API if the page's address has "?mock". The Environment menu lists it only then. */
function pickMockIfAsked() {
    const menu = AppUI.getControl("envApiHost");
    if (!menu || !isMockAsked()) return;
    if (!offersValue(menu, MOCK_ENVIRONMENT)) {
        menu.append(newSelectOption(MOCK_ENVIRONMENT, "Mock Live API (no login)"));
    }
    selectNewOption(menu, MOCK_ENVIRONMENT);
}

const US_CENTRAL1_MODEL = "gemini-3.5-live-early-exp"; // Served only there.

// Prod Vertex does not support WebRTC yet, so it always uses WebSocket.
function isWebSocketOnlyEnvironment(envVal) {
    return envVal === "prod";
}

function syncTransportForEnvironment(envVal) {
    const transportSelect = AppUI.getControl("transportMode");
    if (!transportSelect) return;
    if (isWebSocketOnlyEnvironment(envVal)) {
        if (!AppState.preferredTransport) AppState.preferredTransport = transportSelect.value;
        if (transportSelect.value === "webrtc") transportSelect.value = "websocket";
    } else if (AppState.preferredTransport) {
        // Back from a WebSocket-only environment: restore the user's choice.
        transportSelect.value = AppState.preferredTransport;
    }
}

// On prod mREP, gemini-3.8-live is served by the GRoot "bidi" pool, which
// supports WebRTC; gemini-3.1 models go to "genai-rapid", which does not.
const PROD_US_REP_MODEL = "gemini-3.8-live";

function handleEnvironmentChange() {
    const envVal = AppUI.getValue("envApiHost");
    const modelSelect = AppUI.getControl("liveApiModel");
    if (!modelSelect) return;
    const currentModel = modelSelect.value;
    if (envVal === "prod-us-rep") {
        modelSelect.value = PROD_US_REP_MODEL;
    } else if (currentModel === TRANSLATION_MODEL && envVal !== "prod" && envVal !== MOCK_ENVIRONMENT) {
        modelSelect.value = "gemini-3.1-flash-live-preview-04-2026";
    } else if (
        (currentModel === US_CENTRAL1_MODEL || currentModel === NATIVE_AUDIO_MODEL) &&
        (envVal === "autopush-us-rep" || envVal === "staging-us-rep")
    ) {
        modelSelect.value = "gemini-3.1-flash-live-preview-04-2026";
    }
    syncWithModel();
    syncTransportForEnvironment(envVal);
    saveSettings(); // Programmatic changes don't fire change events.
}

function isTranslationModelPicked() {
    return AppUI.getValue("liveApiModel") === TRANSLATION_MODEL;
}

// What TRANSLATION_MODEL translates into (the table in its page of the Vertex docs).
const TRANSLATOR_LANGUAGES = (
    "af ak am ar az be bg bn ca cs da de el en es et eu fa fi fil fr gl gu ha he hi hr hu hy id is it ja jv ka kk km " +
    "kn ko lo lt lv mk ml mn mr ms my ne nl no pa pl pt-BR pt-PT ro ru rw sd si sk sl sq sr su sv sw ta te th tr uk " +
    "ur uz vi zh-Hans zh-Hant zu"
).split(" ");
// Not the model's own default, English: it is silent when the user already speaks the target language.
const DEFAULT_TRANSLATOR_LANGUAGE = "es";

/** @param {string} code */
function languageName(code) {
    return new Intl.DisplayNames("en", { type: "language", languageDisplay: "standard" }).of(code) ?? code;
}

/** @param {string[]} codes */
function newLanguageOptions(codes) {
    const languages = codes.map((code) => ({ code, name: languageName(code) }));
    languages.sort((a, b) => a.name.localeCompare(b.name, "en"));
    return languages.map(({ code, name }) => newSelectOption(code, `${name} (${code})`));
}

function fillTranslatorLanguages() {
    const options = newLanguageOptions(TRANSLATOR_LANGUAGES);
    // "Reset all settings" goes back to the option with this attribute.
    options.find(({ value }) => value === DEFAULT_TRANSLATOR_LANGUAGE)?.setAttribute("selected", "");
    const menu = AppUI.getControl("translatorLanguage");
    if (!menu) return;
    menu.append(...options);
    // The attribute alone picks nothing if the menu has already rendered without options.
    selectNewOption(menu, DEFAULT_TRANSLATOR_LANGUAGE);
}

// The languages of the other models' voices, besides the default, en-US, in index.html (the tables in the page on
// voices in the Vertex docs, and en-AU and en-GB). The codes without a region are listed only for gemini-3.8-live.
const VOICE_LOCALES = (
    "ar-EG bn-BD de-DE en-AU en-GB en-IN es-US fr-FR hi-IN id-ID it-IT ja-JP ko-KR mr-IN nl-NL pl-PL pt-BR ro-RO " +
    "ru-RU ta-IN te-IN th-TH tr-TR uk-UA vi-VN " +
    "af am az be bg ca ceb cmn cs da el et eu fa fi fil gl gu he hr ht hu hy is jv ka kn kok la lb lo lt lv mai mg mk " +
    "ml mn ms my nb ne nn or pa ps sd si sk sl sq sr sv sw ur"
).split(" ");

function fillVoiceLocales() {
    AppUI.getControl("voiceLocale")?.append(...newLanguageOptions(VOICE_LOCALES));
}

// The preset voices and their tone (from the Live API's page on voices in the Vertex docs).
const PRESET_VOICES = (
    "Achernar soft, Achird friendly, Algenib gravelly, Algieba smooth, Alnilam firm, Aoede breezy, Autonoe bright, " +
    "Callirrhoe easy-going, Charon informative, Despina smooth, Enceladus breathy, Erinome clear, Fenrir excitable, " +
    "Gacrux mature, Iapetus clear, Kore firm, Laomedeia upbeat, Leda youthful, Orus firm, Puck upbeat, " +
    "Pulcherrima forward, Rasalgethi informative, Sadachbia lively, Sadaltager knowledgeable, Schedar even, " +
    "Sulafat warm, Umbriel easy-going, Vindemiatrix gentle, Zephyr bright, Zubenelgenubi casual"
).split(", ");

function fillVoices() {
    const options = () => PRESET_VOICES.map((voice) => {
        const [name, tone] = voice.split(" ");
        return newSelectOption(name, `${name} (${tone})`);
    });
    AppUI.getControl("translatorVoice")?.append(...options());
    // index.html has the default, Puck.
    AppUI.getControl("voiceName")?.append(...options().filter(({ value }) => value !== "Puck"));
}

/** Shows the settings that the picked model has, and goes to an endpoint that serves it. */
function syncWithModel() {
    const picked = isTranslationModelPicked();
    for (const radio of getResponseModalityRadios()) radio.disabled = picked;
    AppUI.setDisabled("enableS2ST", picked);
    AppUI.setHidden("translationModelNote", !picked);
    for (const id of ["translatorLanguage", "translatorVoice", "echoTargetLanguageRow"]) AppUI.setHidden(id, !picked);
    AppUI.setHidden("s2stTargetLanguage", picked);
    syncLanguageMenus();
    syncOutputSettings();
    syncEndpointWithModel();
}

/** The environment that serves single regions, in place of one for "us" as a whole. */
function singleRegion(environment) {
    return environment.replace("-us-rep", "");
}

/**
 * The endpoint to use for a model that only some serve, as near as possible to
 * the one picked now; null for the others, and on the mock, which takes any model.
 * @param {string} model
 * @param {{location: string, environment: string}} now
 */
function endpointForModel(model, { location, environment }) {
    if (environment === MOCK_ENVIRONMENT) return null;
    switch (model) {
        case TRANSLATION_MODEL:
            return { location: "global", environment: "prod" };
        case US_CENTRAL1_MODEL:
            return { location: "us-central1", environment: singleRegion(environment) };
        case NATIVE_AUDIO_MODEL: {
            const multiRegion = ["us", "eu", "global"].includes(location);
            return { location: multiRegion ? "us-central1" : location, environment: singleRegion(environment) };
        }
        default:
            return null;
    }
}

/** Goes to an endpoint that serves the picked model, and back once a model without that need is picked. */
function syncEndpointWithModel() {
    const location = AppUI.getControl("location");
    const environment = AppUI.getControl("envApiHost");
    if (!location || !environment) return;
    const before = AppState.conversationEndpoint;
    const now = { location: location.value, environment: environment.value };
    const needed = endpointForModel(AppUI.getValue("liveApiModel"), now);
    if (needed) {
        if (needed.location === now.location && needed.environment === now.environment) return;
        AppState.conversationEndpoint = before ?? now;
        location.value = needed.location;
        environment.value = needed.environment;
    } else if (before) {
        AppState.conversationEndpoint = null;
        location.value = before.location;
        // Unless the user left the model by picking another environment.
        if (["prod", singleRegion(before.environment)].includes(now.environment)) environment.value = before.environment;
    } else {
        return;
    }
    syncTransportForEnvironment(environment.value);
    saveSettings(); // Programmatic changes don't fire change events.
}

// --- Input Handlers ---
// --- Branded voice samples ---
// Samples are sent as 24 kHz mono 16-bit WAV, the format used by
// feature/Live_API_Branded_Voice.ipynb, whatever format the user provides.
const VOICE_SAMPLE_RATE = 24000;
const MIN_VOICE_SAMPLE_S = 10;
// The voice sample and avatar image travel base64-encoded in the setup message,
// which the backend caps at 64 MB (MAX_CLIENT_MESSAGE_BYTES in main.py) and every
// Connect and resume uploads within SETUP_TIMEOUT_MS. The Live API asks for a
// sample of 10 to 20 s; 20 s is 1.3 MB as base64, 10 s of upload at 1 Mbit/s.
const MAX_VOICE_SAMPLE_S = 20;
// 50 ms of audio with an RMS level up to -60 dBFS counts as silence. Quiet speech
// is around -50, and a muted microphone gives zeros or close to them.
const SILENCE_WINDOW_S = 0.05;
const SILENCE_RMS = 0.001;
const VOICE_LEAD_IN_S = 0.2; // Kept before the first sound, so a soft start isn't cut.
// Checked before a voice file is read, so a huge file is refused without
// decoding it all into memory first. Longer recordings are fine, since only
// their start is used: 5 min of 96 kHz 24-bit stereo WAV is 173 MB.
const MAX_VOICE_FILE_BYTES = 200 * 1024 * 1024;
const MAX_AVATAR_IMAGE_BYTES = 20 * 1024 * 1024;
// Larger avatar images are scaled down before they are sent. The Live API asks
// for less than 5 MB, and every Connect and resume uploads the image within
// SETUP_TIMEOUT_MS: 2 MB takes 21 s at 1 Mbit/s.
const MAX_UNSCALED_AVATAR_BYTES = 2_000_000;
// 831x1478 at 9:16, above the 704x1280 the Live API asks for at least. Even a
// PNG that doesn't compress is under 5 MB at this size (4 bytes per pixel).
const SCALED_AVATAR_PIXELS = 1280 * 960;
// Function declarations are posted to /api/post_endpoint, where aiohttp's
// default client_max_size is 1 MiB. Capping the file at 512 KB leaves headroom
// for the JSON envelope and rejects oversized files at pick time rather than
// failing every Connect with HTTP 413.
const MAX_FC_FILE_BYTES = 512 * 1024;
const BrandedVoices = new Map(); // voice-dropdown value -> { name, base64, note }, a WAV file
const STOCK_AVATAR_NOTE = "Avatar: Piper (stock)";
// What the voice file's and the avatar's notes say while no file is being read.
const fileNotes = { fileName: "", avatarName: STOCK_AVATAR_NOTE };

function setFileNote(id, text) {
    fileNotes[id] = text;
    AppUI.setText(id, text);
}

/** Decoding a long voice file or scaling a large image can take seconds. */
function showReading(id, name) {
    const note = `Reading ${name}...`;
    AppUI.setText(id, note);
    setTimeout(() => {
        if (AppUI.getElement(id)?.textContent === note) announce(note);
    }, 1000); // A quick one has its result said, not this.
}

/** Puts back the note from before showReading(), for a file that isn't used. */
function endReading(id) {
    AppUI.setText(id, fileNotes[id]);
}

function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result).split(",")[1] || "");
        reader.onerror = () => reject(reader.error || new Error("could not read the file."));
        reader.readAsDataURL(blob);
    });
}

/**
 * Returns when the first sound in the audio starts, or -1 if it is all silence.
 * @param {AudioBuffer} audio
 */
function firstSoundS(audio) {
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const size = Math.round(SILENCE_WINDOW_S * audio.sampleRate);
    for (let start = 0; start < audio.length; start += size) {
        const end = Math.min(start + size, audio.length);
        for (const samples of channels) {
            let sum = 0;
            for (let i = start; i < end; i++) sum += samples[i] * samples[i];
            if (sum > SILENCE_RMS ** 2 * (end - start)) return start / audio.sampleRate;
        }
    }
    return -1;
}

/**
 * Converts any audio the browser can decode to a 24 kHz mono WAV sample of at
 * most MAX_VOICE_SAMPLE_S. Longer audio is cut to its start, not counting the
 * first `skippedS` of silence. `originalS` is how long the audio was.
 * @param {ArrayBuffer} audioData
 * @returns {Promise<{base64: string, durationS: number, originalS: number, skippedS: number}>}
 */
async function toVoiceSample(audioData) {
    // Offline contexts can decode too, and need no closing; Chrome limits how
    // many realtime AudioContexts a page may hold.
    const decoded = await new OfflineAudioContext(1, 1, VOICE_SAMPLE_RATE).decodeAudioData(
        audioData
    );
    if (!Number.isFinite(decoded.duration) || decoded.duration <= 0) {
        throw new Error("it contains no audio.");
    }
    const soundS = firstSoundS(decoded);
    if (soundS < 0) {
        throw new Error("it contains only silence.");
    }
    // Audio that fits is sent whole: the Live API asks for at least 10 s.
    const skippedS = decoded.duration > MAX_VOICE_SAMPLE_S ? Math.max(0, soundS - VOICE_LEAD_IN_S) : 0;
    const durationS = Math.min(decoded.duration - skippedS, MAX_VOICE_SAMPLE_S);
    const offline = new OfflineAudioContext(
        1, // Mixing to a mono destination downmixes stereo input.
        Math.ceil(durationS * VOICE_SAMPLE_RATE), // Rendering stops here, cutting longer audio.
        VOICE_SAMPLE_RATE
    );
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0, skippedS);
    const rendered = await offline.startRendering();
    return { base64: await blobToBase64(bufferToWave(rendered)), durationS, originalS: decoded.duration, skippedS };
}

/** Rounds up, so a size over a limit never reads as equal to it. */
function formatMegabytes(bytes) {
    return `${Math.ceil(bytes / 104857.6) / 10} MB`;
}

/** Rounds up, as above. */
function formatKilobytes(bytes) {
    return `${Math.ceil(bytes / 1024)} KB`;
}

/** Adds a voice to the Branded Voice dropdown and selects it. `note` is shown while it is selected. */
function addBrandedVoice(name, base64, note = "") {
    const dropdown = AppUI.getControl("voice-dropdown");
    if (!dropdown) return;
    AppState.voiceAttempt++; // Supersedes voice files still being read.
    const id = `custom-${BrandedVoices.size + 1}`;
    BrandedVoices.set(id, { name, base64, note });
    const option = document.createElement("option");
    option.value = id;
    option.textContent = name;
    dropdown.appendChild(option);
    dropdown.value = id;
    selectBrandedVoice();
}

function selectBrandedVoice() {
    const dropdown = AppUI.getControl("voice-dropdown");
    const voice = dropdown && BrandedVoices.get(dropdown.value);
    AppState.customVoiceBase64 = voice ? voice.base64 : "";
    setFileNote("fileName", voice ? voice.note : "");
    keepInTab(VOICE_KEY, voice ? JSON.stringify(voice) : "");
    syncOutputSettings();
}

/** Puts the voice that was selected back after a reload. */
function restoreBrandedVoice() {
    const kept = keptInTab(VOICE_KEY);
    if (!kept) return;
    const { name, base64, note } = JSON.parse(kept);
    addBrandedVoice(name, base64, note);
}

// --- Custom avatar image ---
/**
 * Scales an image down to SCALED_AVATAR_PIXELS. A JPEG stays one; other types
 * become PNG, which keeps transparency.
 * @param {Blob} blob
 * @param {string} mimeType
 */
async function scaleAvatarImage(blob, mimeType) {
    if (!canReadCanvas()) {
        throw new Error(
            `images over ${formatMegabytes(MAX_UNSCALED_AVATAR_BYTES)} have to be scaled down, and ` +
            `${CANVAS_BLOCKED_MESSAGE} Then choose the image again.`
        );
    }
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, Math.sqrt(SCALED_AVATAR_PIXELS / (bitmap.width * bitmap.height)));
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d"));
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const type = mimeType === "image/jpeg" ? mimeType : "image/png";
    return { blob: await canvas.convertToBlob({ type, quality: 0.95 }), size: `${canvas.width}x${canvas.height}` };
}

/**
 * The type of an image the Live API takes, or "" for any other file. Read from
 * its first bytes: the browser goes by the name, and a saved "photo.jpg" can
 * be WebP, AVIF or HEIC.
 * @param {Blob} blob
 */
async function avatarImageType(blob) {
    const start = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
    if (start.startsWith("\x89PNG")) return "image/png";
    if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
    return start.startsWith("RIFF") && start.endsWith("WEBP") ? "image/webp" : "";
}

/** Sets the avatar image, unless a later avatar choice than `attempt` was made meanwhile. */
async function setAvatarImage(blob, name, attempt) {
    if (blob.size === 0) {
        throw new Error("the image is empty.");
    }
    if (blob.size > MAX_AVATAR_IMAGE_BYTES) {
        throw new Error(
            `it is ${formatMegabytes(blob.size)}; images are limited to ${formatMegabytes(MAX_AVATAR_IMAGE_BYTES)}.`
        );
    }
    const mimeType = await avatarImageType(blob);
    if (!mimeType) {
        throw new Error("its content isn't a PNG, JPEG or WebP image.");
    }
    const scaled = blob.size > MAX_UNSCALED_AVATAR_BYTES ? await scaleAvatarImage(blob, mimeType) : null;
    const base64 = await blobToBase64(scaled ? scaled.blob : blob);
    if (attempt !== AppState.avatarAttempt) return;
    const avatar = { image: base64, mimeType: scaled ? scaled.blob.type : mimeType };
    const note = `Avatar: ${name}${scaled ? ` (scaled to ${scaled.size})` : ""}`;
    showCustomAvatar(avatar, note);
    announce(note);
    keepInTab(AVATAR_KEY, JSON.stringify({ avatar, note }));
}

function showCustomAvatar(avatar, note) {
    AppState.customAvatar = avatar;
    setFileNote("avatarName", note);
    AppUI.setHidden("avatarStockLink", false);
}

function restoreAvatarImage() {
    const kept = keptInTab(AVATAR_KEY);
    if (!kept) return;
    const { avatar, note } = JSON.parse(kept);
    showCustomAvatar(avatar, note);
}

async function handleAvatarFileInputChange(event) {
    const file = event.target.files[0];
    if (!file) return;
    event.target.value = ""; // So choosing the same file again fires change.
    const attempt = ++AppState.avatarAttempt;
    showReading("avatarName", file.name);
    try {
        await setAvatarImage(file, file.name, attempt);
    } catch (error) {
        if (attempt !== AppState.avatarAttempt) return;
        endReading("avatarName");
        AppUI.showModal(`Could not use "${file.name}" as the avatar: ${errorReason(error)}`);
    }
}

async function useSampleAvatar() {
    const attempt = ++AppState.avatarAttempt;
    showReading("avatarName", "the sample image");
    try {
        const response = await fetch("/frontend/assets/avatar_image.jpg");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await setAvatarImage(await response.blob(), "sample image", attempt);
    } catch (error) {
        if (attempt !== AppState.avatarAttempt) return;
        endReading("avatarName");
        AppUI.showModal(`Could not load the sample avatar image: ${errorReason(error)}`);
    }
}

function useStockAvatar() {
    AppState.avatarAttempt++;
    AppState.customAvatar = { image: "", mimeType: "image/png" };
    keepInTab(AVATAR_KEY, "");
    setFileNote("avatarName", STOCK_AVATAR_NOTE);
    announce(STOCK_AVATAR_NOTE);
    AppUI.passFocus("avatarStockLink", "avatarSampleLink");
    AppUI.setHidden("avatarStockLink", true);
}

async function handleAudioFileInputChange(event) {
    const file = event.target.files[0];
    if (!file) return;
    event.target.value = ""; // So choosing the same file again fires change.
    const attempt = ++AppState.voiceAttempt;
    showReading("fileName", file.name);

    try {
        if (file.size === 0) {
            throw new Error("the file is empty.");
        }
        if (file.size > MAX_VOICE_FILE_BYTES) {
            throw new Error(
                `it is ${formatMegabytes(file.size)}; files are limited to ${formatMegabytes(MAX_VOICE_FILE_BYTES)}.`
            );
        }
        const { base64, durationS, originalS, skippedS } = await toVoiceSample(await file.arrayBuffer());
        if (attempt !== AppState.voiceAttempt) return;
        addBrandedVoice(file.name, base64, `File: ${file.name} (${durationS.toFixed(1)} s)`);
        let cutNote = "";
        if (skippedS > 0) {
            cutNote = `The ${durationS.toFixed(1)} s after the silence at its start are used as the sample. `;
        } else if (originalS > durationS) {
            cutNote = `Only its first ${MAX_VOICE_SAMPLE_S} s are used as the sample. `;
        }
        AppUI.showModal(
            durationS < MIN_VOICE_SAMPLE_S
                ? `"${file.name}" is ${durationS.toFixed(1)} s long` +
                  `${skippedS > 0 ? " without the silence at its start" : ""}. It is selected, but a ` +
                  `sample of at least ${MIN_VOICE_SAMPLE_S} s gives a more faithful voice.`
                : `Branded voice "${file.name}" is selected. ${cutNote}It applies from the next connection.`
        );
    } catch (error) {
        console.error("Could not read voice sample:", error);
        if (attempt !== AppState.voiceAttempt) return;
        endReading("fileName");
        AppUI.showModal(`Could not use "${file.name}" as a voice sample: ${errorReason(error)}`);
    }
}

async function handleFcFileInputChange(event) {
    const file = event.target.files[0];
    if (!file) return;
    event.target.value = ""; // So choosing the same file again fires change.
    const attempt = ++AppState.fcAttempt;

    try {
        if (file.size > MAX_FC_FILE_BYTES) {
            throw new Error(
                `it is ${formatKilobytes(file.size)}; files are limited to ${formatKilobytes(MAX_FC_FILE_BYTES)}.`
            );
        }
        // Rejects if the file was moved or changed since it was picked. The
        // browsers' messages ("The operation was aborted.") don't say that.
        const text = await file.text().catch((error) => {
            throw new Error(`the file can't be read (${errorReason(error)})`);
        });
        if (attempt !== AppState.fcAttempt) return;
        const declarations = GeminiLiveAPI.toFunctionDeclarations(JSON.parse(text));
        const unnamed = declarations.filter((d) => !d || typeof d.name !== "string" || !d.name.trim());
        if (declarations.length === 0 || unnamed.length > 0) {
            throw new Error("expected a list of function declarations, each with a non-empty name");
        }
        const names = declarations.map((d) => d.name.trim()).join(", ");
        const note = `File: ${file.name} (${names})`;
        useFunctionDeclarations(declarations, note);
        keepInTab(TOOLS_KEY, JSON.stringify({ declarations, note }));
        const sent = sendFunctionDeclarations();
        AppUI.showModal(
            `Loaded ${declarations.length} function declaration(s) from "${file.name}". ` +
            (sent ? "The model can use them now." : "They apply from the next connection.")
        );
    } catch (error) {
        if (attempt !== AppState.fcAttempt) return;
        AppUI.showModal(`Could not use "${file.name}": ${errorReason(error)}`);
    }
}

function useFunctionDeclarations(declarations, note) {
    AppState.functionCallDefinition = declarations;
    AppUI.setText("fcFileName", note);
    AppUI.setHidden("fcRemove", false);
}

/** Gives a running session the declarations chosen now; false if it can't take them. */
function sendFunctionDeclarations() {
    const declarations = AppState.functionCallDefinition;
    if (!AppState.geminiLiveApi.updateFunctionCall(declarations)) return false;
    saveUploadsLost();
    newSystemMessage(
        declarations ? "Sent the new function declarations to the model." : "Removed the model's functions."
    );
    return true;
}

/** Puts the uploaded declarations back after a reload, as the conversation may go on. */
function restoreFunctionDeclarations() {
    const kept = keptInTab(TOOLS_KEY);
    if (!kept) return;
    const { declarations, note } = JSON.parse(kept);
    useFunctionDeclarations(declarations, note);
}

function removeFunctionDeclarations() {
    AppState.fcAttempt++;
    AppState.functionCallDefinition = null;
    keepInTab(TOOLS_KEY, "");
    AppUI.setText("fcFileName", "");
    AppUI.passFocus("fcRemove", "fcUploadBtn");
    AppUI.setHidden("fcRemove", true);
    if (!sendFunctionDeclarations()) noteNextConnection();
}

/** @returns {NodeListOf<FormControl>} */
function getResponseModalityRadios() {
    return document.querySelectorAll('md-radio[name="responseModality"]');
}

function getSelectedResponseModality() {
    let selectedValue = "VIDEO";
    for (const radioButton of getResponseModalityRadios()) {
        if (radioButton.checked) {
            selectedValue = radioButton.value;
            break;
        }
    }
    return selectedValue;
}

// --- Live API Response Coordinator ---
function isWebRtcTransport() {
    return AppState.geminiLiveApi.transportMode === "webrtc";
}

// Reasons for the end of a turn that aren't a failure: none given, or the model
// chose to stay silent, as the user wasn't talking to it or hadn't finished.
// The others are blocked input or answers and invalid function calls.
const QUIET_TURN_ENDS = new Set(["TURN_COMPLETE_REASON_UNSPECIFIED", "RESPONSE_REJECTED", "NEED_MORE_INPUT"]);

function handleReceiveResponse(messageResponse) {
    switch (messageResponse.type) {
        case "SETUP COMPLETE": {
            const api = AppState.geminiLiveApi;
            const transport = isWebRtcTransport() ? "WebRTC" : "WebSocket";
            // The server's session ID finds this session in server-side logs.
            const session = messageResponse.sessionId ? `, session ${messageResponse.sessionId}` : "";
            newSystemMessage(
                `Setup complete: ${api.model} on ${api.endPoint} over ${transport}${session}.`
            );
            AppUI.setText("server-session-id", messageResponse.sessionId || "--");
            startConnectionTimer();
            break;
        }
        case "GENERATION_STARTED":
            // Over WebRTC without output transcripts, this is the only sign
            // of the response the client sees (audio arrives over RTP).
            if (isWebRtcTransport() && !AppState.geminiLiveApi.enableOutputTranscript) {
                markModelResponse("generation start");
            }
            endUserLine();
            setModelSpeaking(true);
            break;
        case "AUDIO":
            if (!AppState.geminiLiveApi.textAnswers) markModelResponse();
            setModelSpeaking(true);
            if (isWebRtcTransport() || AppState.geminiLiveApi.textAnswers) {
                break;
            }
            AppState.liveAudioOutputManager.playAudioChunk(messageResponse.data);
            break;
        case "VIDEO":
            if (isWebRtcTransport()) {
                break;
            }
            AppState.liveVideoOutputManager.playVideoChunk(messageResponse.data, messageResponse.mimeType || "");
            break;
        case "TEXT":
            markModelResponse();
            endUserLine();
            setModelSpeaking(true);
            // Model text is exact, unlike transcripts; leave its spacing alone.
            appendTranscript("output", messageResponse.data, { fixSpacing: false });
            break;
        case "RESUMPTION": {
            console.log("Resumption handle received: ", messageResponse.data);
            const resumptionHandle = AppUI.getControl("handle");
            if (resumptionHandle) resumptionHandle.value = messageResponse.data;
            saveHandle();
            break;
        }
        case "GO_AWAY":
            console.log("GoAway message received. Time left: ", messageResponse.data);
            if (!goAwayTimer) leaveBetweenTurns(messageResponse.data);
            break;
        case "INPUT_TRANSCRIPTION":
            if (messageResponse.data) markUserTurnEnd("speech");
            appendTranscript("input", messageResponse.data);
            if (messageResponse.finished) closeTranscriptLine("input");
            break;
        case "OUTPUT_TRANSCRIPTION":
            markModelResponse();
            endUserLine();
            setModelSpeaking(true);
            appendTranscript("output", messageResponse.data);
            if (messageResponse.finished) closeTranscriptLine("output");
            break;
        case "SOURCES": {
            const { pages, queries } = messageResponse.data;
            for (const { title, uri } of pages) ChatState.sources.set(uri, title || uri);
            for (const query of queries) {
                ChatState.searches.set(`https://www.google.com/search?q=${encodeURIComponent(query)}`, query);
            }
            if (AppUI.isHidden("speaking")) showSources(); // Else they follow the answer.
            break;
        }
        case "END_OF_TURN":
            closeTranscriptLine("output");
            if (isTranslating()) closeTranscriptLine("input");
            setModelSpeaking(false);
            endModelResponse();
            if (messageResponse.reason && !QUIET_TURN_ENDS.has(messageResponse.reason)) {
                closeTranscriptLine("input"); // No answer may have come to close it.
                newErrorMessage(`The model's answer is missing or cut short (${messageResponse.reason}).`);
            }
            break;
        case "INTERRUPT":
            AppState.liveAudioOutputManager.clear();
            AppState.liveVideoOutputManager.interrupt();
            endModelResponse({ interrupted: true });
            closeTranscriptLine("output");
            if (isTranslating()) closeTranscriptLine("input");
            setModelSpeaking(false);
            newSystemMessage("Interrupted.");
            break;
        case "VOICE_ACTIVITY":
            if (messageResponse.data === "ACTIVITY_START") {
                // A frame in flight when the mic stopped or a manual turn ended
                // would clear the turn's end time and bring "hearing you" back
                // with no ACTIVITY_END to clear it (e.g. over WebRTC).
                if (isMicOn() && (!AppState.geminiLiveApi.disableDetection || AppState.userTurnActive)) {
                    markUserSpeechStart();
                    showHearingUser(true);
                }
            } else if (messageResponse.data === "ACTIVITY_END") {
                markUserTurnEnd("end of speech");
                showHearingUser(false);
            }
            break;
        case "FUNCTION_CALL":
            closeTranscriptLine("input");
            handleFunctionCallRequest(messageResponse.data).catch((error) => {
                console.error("Failed to handle function call request:", error);
            });
            break;
        case "FUNCTION_CALL_CANCELLATION":
            cancelFunctionCalls(messageResponse.data);
            break;
        case "USAGE":
            showUsage(messageResponse.data);
            break;
        default:
            console.warn("Unhandled message type:", messageResponse.type);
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
    // The response was interrupted, and its END_OF_TURN is still to come.
    interrupted: false,
    // Whether the user spoke since the last turn ended; null if the server hasn't sent voice activity.
    /** @type {boolean | null} */
    spoke: null,
};

// How exact each turn end is. A less exact one doesn't move a turn end already
// recorded: transcripts trail the end of speech, and with manual activity the
// server echoes ACTIVITY_END ~200 ms after the Done speaking click.
const TURN_END_RANK = { speech: 0, "end of speech": 1, "end of turn": 2, text: 2, "function result": 2 };

/**
 * Records (or moves) the end of the user's turn. Once the model is answering,
 * turn ends (trailing transcripts, an echoed ACTIVITY_END) belong to the turn
 * it is answering and are ignored, unless the user spoke again over it.
 * With `force` (a typed message) the turn end is always recorded; over the
 * model's answer it counts for the model's next response, like speech over it.
 * The rest of a transcript can also come after the whole turn, and starts no new one.
 */
function markUserTurnEnd(source, { force = false } = {}) {
    if (source === "speech" && LatencyState.spoke === false) return;
    if (force && LatencyState.responding) LatencyState.speechOverModel = true;
    if (LatencyState.responding && !LatencyState.speechOverModel) return;
    if (!force && LatencyState.turnEndedAt !== null && TURN_END_RANK[source] < TURN_END_RANK[LatencyState.source]) {
        return;
    }
    LatencyState.turnEndedAt = performance.now();
    LatencyState.source = source;
}

/** The user (re)started speaking, so their turn hasn't ended yet. */
function markUserSpeechStart() {
    LatencyState.turnEndedAt = null;
    LatencyState.spoke = true;
    if (LatencyState.responding) LatencyState.speechOverModel = true;
}

/** The model's first response in a turn; `what` names it if not audio/text. */
function markModelResponse(what = "") {
    if (isTranslator()) return; // It doesn't wait for the end of a turn.
    if (LatencyState.responding) return; // A later part of the same response.
    LatencyState.responding = true;
    LatencyState.speechOverModel = false;
    LatencyState.interrupted = false;
    if (LatencyState.turnEndedAt === null) return;
    const ms = Math.round(performance.now() - LatencyState.turnEndedAt);
    LatencyState.turnEndedAt = null;
    const after = {
        text: "after text",
        speech: "after last transcript",
        "end of speech": "after end of speech",
        "end of turn": "after Done speaking",
        "function result": "after function result",
    }[LatencyState.source];
    AppUI.setText("response-latency", `${ms.toLocaleString()} ms ${after}${what ? ` (to ${what})` : ""}`);
}

function resetLatencyTurn() {
    LatencyState.turnEndedAt = null;
    LatencyState.responding = false;
    LatencyState.speechOverModel = false;
    LatencyState.interrupted = false;
    LatencyState.spoke = null;
}

/**
 * The model's response ended (turn complete or interrupted). Speech over it
 * that already ended is the turn the next response answers, e.g. with
 * interruption off. So is the input that interrupted it; the interrupted turn's
 * own END_OF_TURN, which follows, doesn't end that one.
 */
function endModelResponse({ interrupted = false } = {}) {
    const answersNext = interrupted || LatencyState.interrupted || LatencyState.speechOverModel;
    if (!answersNext) {
        LatencyState.turnEndedAt = null;
        if (LatencyState.spoke) LatencyState.spoke = false;
    }
    LatencyState.responding = false;
    LatencyState.speechOverModel = false;
    LatencyState.interrupted = interrupted;
}

// --- Connection age ---
// Time since the current connection was set up (reset by resumption). The
// server sends GoAway based on connection age, so this helps when testing it.
/** @type {number | null} */
let connectionTimer = null;

function startConnectionTimer() {
    stopConnectionTimer();
    const startedAt = performance.now();
    const tick = () => {
        const seconds = Math.floor((performance.now() - startedAt) / 1000);
        AppUI.setText(
            "connection-age",
            `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
        );
    };
    tick();
    connectionTimer = setInterval(tick, 1000);
}

function stopConnectionTimer() {
    clearInterval(connectionTimer);
    connectionTimer = null;
}

// Keeps a phone from locking its screen, which suspends the page, in a voice
// session without touches. Set from the click on Connect to the session's end;
// the promise gives undefined if the browser refuses (e.g. on a low battery).
/** @type {Promise<WakeLockSentinel | undefined> | null | undefined} */
let wakeLock = null;

function keepScreenOn() {
    letScreenSleep();
    // Not in every browser, nor on a page opened over plain HTTP.
    wakeLock = navigator.wakeLock?.request("screen").catch(() => undefined);
}

function letScreenSleep() {
    wakeLock?.then((lock) => lock?.release());
    wakeLock = null;
}

/**
 * Makes the browser ask before a reload or a closed tab ends the session. Only
 * listened for during one: the browser asks whenever this runs.
 * @param {BeforeUnloadEvent} event
 */
function askBeforeLeaving(event) {
    event.preventDefault();
    event.returnValue = true; // For Chrome before 119.
}

function showUsage(usage) {
    // The server leaves out counts that are 0.
    const prompt = usage.promptTokenCount ?? usage.prompt_token_count ?? 0;
    const total = usage.totalTokenCount ?? usage.total_token_count ?? 0;
    AppUI.setText("usage-tokens", `${prompt.toLocaleString()} in / ${total.toLocaleString()} total`);
}

/**
 * Whether the user is speaking or waits for (the rest of) an answer. The server
 * sends a handle after each turn, so continuing from the latest loses this one.
 */
function isTurnUnfinished() {
    const answered = LatencyState.turnEndedAt === null && !LatencyState.responding;
    const speaking = AppState.userTurnActive || !AppUI.isHidden("hearing");
    return !isTranslating() && (speaking || !answered);
}

const TURN_LOST_MESSAGE =
    "The model hadn't finished answering, so what you said last may be lost. Repeat it once you're connected.";

function sayTurnLost() {
    newSystemMessage(TURN_LOST_MESSAGE);
}

/** Says what a resume loses, if anything: the turn in progress and the results of running function calls. */
function sayLostOnResume() {
    const turnLost = isTurnUnfinished();
    if ([...activeFunctionCalls].some((call) => !call.cancelled)) {
        newSystemMessage(
            "Function calls were still running, so the model won't get their results" +
            `${turnLost ? ", and what you said last may be lost" : ""}. Ask again once you're connected.`
        );
    } else if (turnLost) {
        sayTurnLost();
    }
}

// The server announces the end of a connection (GoAway) about a minute ahead.
// The page leaves it this long before the end, even during a turn.
const GO_AWAY_MARGIN_MS = 10000;
// A turn's handle and the last of its sound can arrive just after its end.
const TURN_SETTLE_MS = 1000;
/** @type {ReturnType<typeof setInterval> | null} */
let goAwayTimer = null;

/**
 * Acts on a GoAway once no turn is in progress, so that no answer is cut off
 * and the first turn's handle has come.
 * @param {string} timeLeft - Until the server closes this connection, e.g. "60s".
 */
function leaveBetweenTurns(timeLeft) {
    const deadline = performance.now() + (parseFloat(timeLeft) * 1000 - GO_AWAY_MARGIN_MS);
    let busyAt = -Infinity;
    const leaveIfQuiet = () => {
        const now = performance.now();
        if (isTurnUnfinished() || activeFunctionCalls.size > 0) busyAt = now;
        const canWait = AppState.geminiLiveApi.enableSessionResumption && now < deadline;
        if (canWait && now - busyAt < TURN_SETTLE_MS) return;
        stopGoAwayTimer();
        leaveConnection();
    };
    goAwayTimer = setInterval(leaveIfQuiet, 250);
    leaveIfQuiet();
}

/** Resumes the session on a new connection, or says why it will end. */
function leaveConnection() {
    switch (AppState.geminiLiveApi.goAwayAction()) {
        case "resume":
            newSystemMessage("Connection expiring. Reconnecting for session resumption...");
            sayLostOnResume();
            handleSessionResumptionReconnect();
            break;
        case "limited":
            newErrorMessage(
                "The server keeps closing connections, so the session won't be resumed " +
                "again; it ends when the server closes this connection."
            );
            break;
        default:
            newSystemMessage(
                "The server will close this connection soon, which ends the session. One can " +
                "continue on a new connection only if session resumption was on at Connect and " +
                "the server has sent a handle."
            );
    }
}

function stopGoAwayTimer() {
    clearInterval(goAwayTimer);
    goAwayTimer = null;
}

/** @param {string} [handle] - "" starts the conversation over. */
async function handleSessionResumptionReconnect(handle = AppState.geminiLiveApi.latestResumptionHandle) {
    const api = AppState.geminiLiveApi;
    stopGoAwayTimer();
    try {
        abortPendingFunctionCalls("replaced");
        setAppStatus("connecting");
        // The age is the old connection's, which is being dropped; the new one's
        // starts at its SETUP COMPLETE.
        stopConnectionTimer();
        AppUI.setText("connection-age", "--");
        closeTranscriptLine("input");
        closeTranscriptLine("output");
        setUserTurnActive(false); // The new session never saw activity_start.
        cancelTurnStart(); // A "Start speaking" waiting on the mic belongs to the old connection.
        AppState.wsAudioStreamActive = false; // The new connection has no audio stream yet.
        showHearingUser(false); // Nor the speech: its ACTIVITY_END won't come.
        resetLatencyTurn();
        if (api.transportMode !== "webrtc") {
            // The new connection streams a new MP4, which needs a fresh MediaSource.
            AppState.liveVideoOutputManager.initMediaSource();
        }
    } catch (error) {
        console.error("Session resumption setup failed:", error);
        api.onErrorMessage(`Could not resume the session: ${errorReason(error)}`);
        return;
    }
    try {
        await api.resume(handle);
    } catch (error) {
        // resume() already reported the error and ended the session.
        console.error("Session resumption failed: ", error);
    }
}

// The simulator is a Gemini call; with BLOCKING tools the model waits for it.
const FUNCTION_RESPONSE_TIMEOUT_MS = 30000;
// How much of a simulated response the chat shows; the model gets all of it.
const FUNCTION_RESULT_CHARS = 300;

// Function calls waiting for or running their simulation: keyed by call ID so
// toolCallCancellation can stop specific calls, plus every active call
// (including those without an ID) so endSession() and resume stop all of them.
// Cancellation is tracked on the entry because AbortController.abort() is a
// no-op once a call has already been aborted by its timeout.
/** @typedef {{name: string, key: string, controller: AbortController, cancelled: boolean}} PendingFunctionCall */
/** @type {Map<string, PendingFunctionCall>} */
const pendingFunctionCalls = new Map();
/** @type {Set<PendingFunctionCall>} */
const activeFunctionCalls = new Set();

/** Aborts every in-flight function-simulator request for the current session. */
function abortPendingFunctionCalls(reason) {
    for (const { controller } of activeFunctionCalls) {
        controller.abort(reason);
    }
    activeFunctionCalls.clear();
    pendingFunctionCalls.clear();
}

/**
 * Handles a toolCallCancellation: the calls with these IDs get no response. The server also names
 * the repeated calls that were ignored, as they never got one, even after the first one's result.
 */
function cancelFunctionCalls(ids) {
    const names = [];
    for (const id of ids) {
        const call = pendingFunctionCalls.get(id);
        if (!call) continue; // Ignored or already answered.
        call.cancelled = true;
        call.controller.abort("cancelled");
        names.push(call.name);
    }
    if (names.length) newSystemMessage("Function calls cancelled: " + names.join(", "));
}

/**
 * The function response for the simulator's answer: its JSON object, so that the model
 * sees the fields and not a string of JSON, or whatever else it wrote as `result`.
 */
function functionResponseFrom(text) {
    let result = text;
    try {
        result = JSON.parse(text);
    } catch {
        // Plain text.
    }
    if (result && typeof result === "object" && !Array.isArray(result)) return result;
    return { status: "ok", retryable: false, result };
}

/**
 * Asks the backend's simulator for a function's response. Returns it with the
 * simulator's text for the chat (none if the call failed), or null if the
 * server cancelled the call or the session ended/reconnected meanwhile.
 *
 * gemini-3.8-live may repeat a call with other arguments unless the response has
 * `status`, `retryable` and `message`.
 * @param {PendingFunctionCall} call - Its controller is aborted with
 *     "cancelled", "disconnected", "replaced", or "timeout".
 */
async function simulateFunctionResponse(funcCall, sessionId, webSocket, call) {
    const { controller } = call;
    // The simulator needs a login, and the mock is for people without one.
    if (isMockAsked() && AppState.geminiLiveApi.environment === MOCK_ENVIRONMENT) {
        const message = `${funcCall.name} succeeded (the same result for every call on the mock)`;
        return { response: { status: "ok", retryable: false, message }, text: message };
    }
    const timer = setTimeout(() => controller.abort("timeout"), FUNCTION_RESPONSE_TIMEOUT_MS);
    try {
        const { response: text } = await AppState.geminiLiveApi.sendPostRequest(
            AppState.geminiLiveApi.frUrl,
            {
                objective: "fr_generate",
                session_id: sessionId,
                functionName: funcCall.name,
                functionArgs: funcCall.args,
            },
            { signal: controller.signal }
        );
        return { response: functionResponseFrom(text), text };
    } catch (error) {
        const reason = controller.signal.reason;
        if (call.cancelled || reason === "cancelled" || reason === "disconnected" || reason === "replaced") {
            return null;
        }
        const cause =
            reason === "timeout"
                ? `the simulator didn't answer within ${FUNCTION_RESPONSE_TIMEOUT_MS / 1000} s`
                : errorReason(error);
        const message = `Function ${funcCall.name} failed: ${cause}`;
        console.error(`Simulating ${funcCall.name} failed:`, error);
        // After a disconnect or reconnect the old session is gone; that isn't the function's fault.
        if (AppState.geminiLiveApi.webSocket === webSocket && AppState.geminiLiveApi.sessionId === sessionId) {
            newErrorMessage(message);
        }
        // Answer anyway: with BLOCKING tools the model waits for a response.
        return { response: { status: "error", retryable: false, message } };
    } finally {
        clearTimeout(timer);
    }
}

/** A function call as the chat shows it. */
function functionCallText({ name, args }) {
    return `${name}(${JSON.stringify(args || {})})`;
}

/** The same for equal calls: `args` is a map, whose fields the API can send in any order. */
function functionCallKey({ name, args }) {
    const sorted = (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value;
    return `${name}(${JSON.stringify(args || {}, sorted)})`;
}

/**
 * The calls without those that repeat one from an earlier message whose result the model
 * doesn't have yet. It does that at times while the conversation goes on (NON_BLOCKING), and
 * would announce both results. Two equal calls in one message are meant, so both run.
 */
function withoutRepeatedCalls(functionCalls) {
    const running = new Set([...activeFunctionCalls].filter((call) => !call.cancelled).map((call) => call.key));
    return functionCalls.filter((funcCall) => {
        if (!running.has(functionCallKey(funcCall))) return true;
        newSystemMessage(
            `Ignored a repeated function call, as the first one is still running: ${functionCallText(funcCall)}`
        );
        return false;
    });
}

/** Whether the model goes on without this function's result: its declaration says so, or else the menu at Connect. */
function isNonBlocking(name) {
    const { functionCallDefinition, toolBehavior } = AppState.geminiLiveApi;
    const declaration = functionCallDefinition?.find((d) => d.name === name);
    return (declaration?.behavior ?? toolBehavior) === "NON_BLOCKING";
}

async function handleFunctionCallRequest(requestedCalls) {
    console.log("Function call requested: ", requestedCalls);
    const functionCalls = withoutRepeatedCalls(requestedCalls);
    const api = AppState.geminiLiveApi;
    const webSocket = api.webSocket;
    const sessionId = api.sessionId;
    const calls = [];

    // Of the Scheduling menu, which applies only to NON_BLOCKING functions. With BLOCKING picked it is
    // disabled, and the server's default, WHEN_IDLE, goes for those that the file declares NON_BLOCKING.
    const schedulingVal = api.toolBehavior === "NON_BLOCKING" ? api.fcScheduling || "WHEN_IDLE" : null;
    // Sequential, since the simulator is one chat session per connection.
    const responses = [];
    try {
        for (const funcCall of functionCalls) {
            newSystemMessage(`Function call: ${functionCallText(funcCall)}`);
            const key = functionCallKey(funcCall);
            const call = { name: funcCall.name, key, controller: new AbortController(), cancelled: false };
            calls.push(call);
            activeFunctionCalls.add(call);
            if (funcCall.id) {
                pendingFunctionCalls.set(funcCall.id, call);
            }
        }
        for (const [i, funcCall] of functionCalls.entries()) {
            if (api.webSocket !== webSocket) break;
            if (calls[i].cancelled || calls[i].controller.signal.aborted) continue; // Cancelled before it started.
            const simulated = await simulateFunctionResponse(funcCall, sessionId, webSocket, calls[i]);
            if (!simulated) continue;
            const item = { id: funcCall.id, name: funcCall.name, response: simulated.response };
            // Beside `response`, whose content is only data for the model.
            const nonBlocking = isNonBlocking(funcCall.name);
            if (nonBlocking && schedulingVal) item.scheduling = schedulingVal;
            responses.push({ call: calls[i], item, nonBlocking, text: simulated.text });
        }
    } finally {
        for (const [i, call] of calls.entries()) {
            const { id } = functionCalls[i];
            activeFunctionCalls.delete(call);
            if (pendingFunctionCalls.get(id) === call) pendingFunctionCalls.delete(id);
        }
    }
    // Calls cancelled while a later one ran aren't answered either.
    const answered = responses.filter(({ call }) => !call.cancelled);
    // The connection that made these calls has closed or been replaced; a new one doesn't know their IDs.
    if (api.webSocket !== webSocket) return;
    if (!answered.length) return; // All cancelled.
    for (const { item, text } of answered) {
        if (text === undefined) continue; // It failed, and simulateFunctionResponse() has shown that.
        const line = text.trim().replace(/\s+/g, " "); // Often pretty-printed JSON.
        const shown = line.length > FUNCTION_RESULT_CHARS ? `${line.slice(0, FUNCTION_RESULT_CHARS)}…` : line;
        newSystemMessage(`Simulated result of ${item.name}: ${shown}`);
    }
    // The model waited, so what it says now isn't the rest of what it said before the call.
    if (answered.some(({ nonBlocking }) => !nonBlocking)) closeTranscriptLine("output");
    const functionResponses = answered.map(({ item }) => item);
    AppState.geminiLiveApi.sendMessage({ toolResponse: { functionResponses } });
    // A NON_BLOCKING function's result is answered in a turn of its own, a BLOCKING one's in
    // the turn that called it, unless that has ended.
    const ownTurn = answered.some(({ item, nonBlocking }) =>
        nonBlocking ? item.scheduling !== "SILENT" : !LatencyState.responding
    );
    if (ownTurn && LatencyState.turnEndedAt === null) markUserTurnEnd("function result", { force: true });
}

// --- Chat Interface Helpers ---
const ChatState = {
    // The text of the chat line each transcript stream is appending to, if any.
    /** @type {{input: HTMLElement | null, output: HTMLElement | null}} */
    transcriptLines: { input: null, output: null },
    // The web pages and Google searches behind the current answer: link -> text.
    /** @type {Map<string, string>} */
    sources: new Map(),
    /** @type {Map<string, string>} */
    searches: new Map(),
    // Shown while the microphone is on but muted outside the page.
    /** @type {HTMLElement | null} */
    micMutedLine: null,
    // The last session's links to its avatar video. Each blob URL keeps its
    // MP4 in memory until revoked, so the next Connect releases them.
    /** @type {HTMLAnchorElement[]} */
    savedVideoLinks: [],
};

const TRANSCRIPT_LABELS = { input: "You: ", output: "Gemini: " };

const ANNOUNCER_BATCH_MS = 100;
const ANNOUNCER_QUIET_MS = 10000;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let announcerTimer;
/** @type {string[]} */
let linesToAnnounce = [];

/**
 * Has a screen reader say `text`. The chat log isn't a live region itself: Chrome
 * reports a line as new each time a transcript fragment is added to it, so Orca
 * read a spoken answer from its start again and again, over the model's voice.
 */
function announce(text) {
    linesToAnnounce.push(text);
    if (linesToAnnounce.length === 1) sayAnnouncedSoon();
}

/** Not at once: more lines may follow, and Firefox misses one added just as a dialog closes. */
function sayAnnouncedSoon() {
    setTimeout(sayAnnounced, ANNOUNCER_BATCH_MS);
}

/** Says the waiting lines as one paragraph: Chrome reports two added together one by one and then both again. */
function sayAnnounced() {
    const announcer = AppUI.getElement("announcer");
    // An open dialog hides the page from screen readers: they are said when it closes.
    const dialog = /** @type {HTMLDialogElement | null} */ (AppUI.getElement("dialog"));
    if (!announcer || !linesToAnnounce.length || dialog?.open) return;
    const line = document.createElement("p");
    line.textContent = linesToAnnounce.join(" ");
    linesToAnnounce = [];
    announcer.appendChild(line);
    // Not while adding a line: Chrome would report the lines that stay as new, too.
    clearTimeout(announcerTimer);
    announcerTimer = setTimeout(clearAnnouncer, ANNOUNCER_QUIET_MS);
}

/** Also when a dialog closes: Chrome would report the lines from before it as new. */
function clearAnnouncer() {
    AppUI.getElement("announcer")?.replaceChildren();
}

/** Announces a finished line of the model's answer if it isn't heard. */
function announceAnswer(words) {
    if (words && AppState.geminiLiveApi.textAnswers) announce(words.textContent);
}

/**
 * Appends a line to the chat log and keeps it scrolled to the bottom, unless
 * the user has scrolled up to read earlier messages.
 * @param {string} text
 * @param {"user"|"model"|"system"|"error"} kind
 * @param {(Node|string)[]} [more] - What follows the text, e.g. links.
 * @returns {HTMLElement|null} The new line.
 */
function addMessageToChat(text, kind = "system", more = []) {
    const textChat = AppUI.getElement("text-chat");
    if (!textChat) return null;

    const atBottom = textChat.scrollHeight - textChat.scrollTop - textChat.clientHeight < 24;
    const line = document.createElement("p");
    line.className = `chat-line chat-${kind}`;
    line.textContent = text; // Secure against XSS
    line.append(...more);
    textChat.appendChild(line);
    AppUI.setSoftDisabled("saveChatBtn", false);
    if (atBottom) {
        textChat.scrollTop = textChat.scrollHeight;
    }
    // Not what was said, nor the lines a reload restores while the log is hidden.
    if (kind !== "user" && kind !== "model" && !textChat.hidden) announce(line.textContent);
    return line;
}

/**
 * Downloads the chat log as a text file, each message starting on a new line and
 * each web link followed by its address.
 */
function saveChat() {
    const lines = [...document.querySelectorAll("#text-chat > .chat-line")].map((line) => {
        const parts = [...line.childNodes].map((node) => {
            // Saved avatar videos are links too, without a target: their addresses end with the page.
            const { target, href, textContent } = /** @type {HTMLAnchorElement} */ (node);
            return target && href !== textContent ? `${textContent} <${href}>` : textContent;
        });
        return `${parts.join("")}\n`;
    });
    downloadBlob(new Blob(lines, { type: "text/plain;charset=utf-8" }), `chat_${Date.now()}.txt`);
}

/**
 * Keeps the newest message in view when the chat's height changes (the window,
 * the avatar video or the resize handle), unless the user has scrolled up.
 */
function keepChatAtBottom() {
    const textChat = AppUI.getElement("text-chat");
    if (!textChat) return;
    let atBottom = true;
    let height = textChat.clientHeight;
    textChat.addEventListener("scroll", () => {
        // An event queued before a height change would look like scrolling up.
        if (textChat.clientHeight !== height) return;
        atBottom = textChat.scrollHeight - textChat.scrollTop - height < 24;
    });
    new ResizeObserver(() => {
        height = textChat.clientHeight;
        if (atBottom) textChat.scrollTop = textChat.scrollHeight;
    }).observe(textChat);
}

function newSystemMessage(message) {
    // Collapse repeats (e.g. several interruptions in a row) into a count.
    const textChat = AppUI.getElement("text-chat");
    const last = /** @type {HTMLElement | null} */ (textChat && textChat.lastElementChild);
    if (last && last.classList.contains("chat-system") && last.dataset.message === message) {
        last.dataset.count = String(Number(last.dataset.count || 1) + 1);
        last.textContent = `${message} (×${last.dataset.count})`;
        announce(message);
        return last;
    }
    const line = addMessageToChat(message, "system");
    if (line) line.dataset.message = message;
    return line;
}

/** A system message about the page as it is now, which a reload leaves out of the chat. */
function newPassingMessage(message) {
    const line = newSystemMessage(message);
    if (line) line.dataset.passing = "";
    return line;
}

function newErrorMessage(message) {
    return addMessageToChat(message, "error");
}

/**
 * Adds a chat line for an utterance.
 * @param {"input"|"output"} stream
 * @param {string} [lang] - The language of its words, if known.
 * @returns {HTMLElement} The element for its words.
 */
function newTranscriptLine(stream, lang) {
    // <bdi> runs in the direction of its first letter, whatever the label's:
    // otherwise an Arabic sentence has its period at the wrong end.
    const words = document.createElement("bdi");
    if (lang) words.lang = lang;
    const line = addMessageToChat(TRANSCRIPT_LABELS[stream], stream === "input" ? "user" : "model");
    keepOriginalText(line);
    line?.append(words);
    return words;
}

/** Whether the session's model only translates, all the time rather than in turns. */
function isTranslator() {
    return AppState.geminiLiveApi.model === TRANSLATION_MODEL;
}

function isTranslating() {
    return AppState.geminiLiveApi.enableS2ST || isTranslator();
}

/** The model has begun to answer. A translation can begin while the user still talks. */
function endUserLine() {
    if (!isTranslating()) closeTranscriptLine("input");
}

// A sentence without an end (Thai has no punctuation) moves to a new line after this much.
const LONG_TRANSCRIPT_CHARS = 200;

/** Where in `text`, which follows `shown`, the next sentence starts; -1 if it doesn't. */
function nextSentenceStart(shown, text) {
    const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(shown + text);
    let start = 0;
    for (const { index } of sentences) {
        if (index >= shown.length) return index - shown.length;
        start = index;
    }
    return shown.length - start > LONG_TRANSCRIPT_CHARS ? 0 : -1;
}

/**
 * Streams transcript text into one chat line per utterance. A line that isn't
 * the chat's last any more ends with its sentence, so that new text stays at the
 * bottom: below a system message (e.g. a function's result), and in a
 * translation, where the user and the model can talk at once, below any line.
 * @param {"input"|"output"} stream
 * @param {string} text
 * @param {{fixSpacing?: boolean}} [options] - fixSpacing: add the space that
 *     transcript fragments sometimes omit after a sentence.
 */
function appendTranscript(stream, text, { fixSpacing = true } = {}) {
    const textChat = AppUI.getElement("text-chat");
    if (!text || !textChat) return;
    let words = ChatState.transcriptLines[stream];
    if (words?.isConnected) {
        // Fragments don't always carry the space after a sentence ("dog.She").
        if (fixSpacing && /[.!?]$/.test(words.textContent) && /^\p{L}/u.test(text)) {
            text = " " + text;
        }
        const last = textChat.lastElementChild;
        if (words.parentElement !== last && (isTranslating() || !last?.matches(".chat-user, .chat-model"))) {
            const start = nextSentenceStart(words.textContent, text);
            if (start >= 0) {
                addWords(textChat, words, text.slice(0, start));
                if (stream === "output") announceAnswer(words);
                words = null;
                text = text.slice(start).trimStart();
            }
        }
    }
    if (!words?.isConnected) {
        // Tells a screen reader which voice to use. The canonical form of the
        // menu's "cmn" is "zh", the usual tag for Mandarin voices.
        const translated = stream === "output" && isTranslating();
        const language = AppState.geminiLiveApi.s2stTargetLanguage;
        words = newTranscriptLine(stream, translated ? Intl.getCanonicalLocales(language)[0] : "");
        ChatState.transcriptLines[stream] = words;
    }
    addWords(textChat, words, text);
}

/** Adds text to a chat line and keeps the chat at the bottom if it is there. */
function addWords(textChat, words, text) {
    const atBottom = textChat.scrollHeight - textChat.scrollTop - textChat.clientHeight < 24;
    // A new text node, not `textContent +=`, which drops the user's selection in the line.
    words.append(text);
    if (atBottom) {
        textChat.scrollTop = textChat.scrollHeight;
    }
}

/** Ends the current utterance, so the next transcript text starts a new line. */
function closeTranscriptLine(stream) {
    if (stream === "output") announceAnswer(ChatState.transcriptLines.output);
    ChatState.transcriptLines[stream] = null;
    if (stream === "output") showSources();
}

/** Lists what the model's answer is based on, if it used Google Search. */
function showSources() {
    const { sources, searches } = ChatState;
    if (sources.size) addLinksToChat("Sources: ", [...sources]);
    if (searches.size) addLinksToChat("Google searches: ", [...searches]);
    sources.clear();
    searches.clear();
}

/**
 * @param {string} label
 * @param {[string, string][]} links - The address and text of each.
 */
function addLinksToChat(label, links) {
    const nodes = links.flatMap(([href, text], i) => {
        const link = document.createElement("a");
        link.href = href;
        link.textContent = text; // Secure against XSS
        link.target = "_blank"; // Leaving the page would end the session.
        link.rel = "noopener noreferrer";
        return i ? [", ", link] : [link];
    });
    return keepOriginalText(addMessageToChat(label, "system", nodes));
}

/**
 * Has the browser's page translation leave a line alone. The chat log is read from the page, so a
 * reload and "Save chat" would keep the translation instead, and cut it where the English label ends.
 */
function keepOriginalText(line) {
    if (line) line.translate = false;
    return line;
}

/**
 * Explains why input wasn't sent: the session only takes it once the server
 * has confirmed the setup, which a resume or a WebRTC connect waits for.
 * @param {string} action - What the user tried, e.g. "speaking".
 */
function notReadyMessage(action) {
    return AppUI.isHidden("disconnected")
        ? `The session is still connecting. Try ${action} again once it's connected.`
        : `Connect before ${action}.`;
}

function newUserMessage() {
    const textMessage = AppUI.getControl("text-message");
    if (!textMessage) return;

    const val = textMessage.value;
    if (val.trim() === "") return;

    const api = AppState.geminiLiveApi;
    if (api.isSetupComplete && isTranslator()) {
        AppUI.showModal(`${TRANSLATION_MODEL} translates only speech. Turn on the microphone and speak.`);
        return;
    }
    if (!api.sendTextMessage(val)) {
        AppUI.showModal(notReadyMessage("sending a message"));
        return; // The text stays in the box to send later.
    }
    closeTranscriptLine("input");
    closeTranscriptLine("output");
    // Show it, and follow the answer, even if the user had scrolled up.
    const textChat = AppUI.getElement("text-chat");
    if (textChat) textChat.scrollTop = textChat.scrollHeight;
    appendTranscript("input", val, { fixSpacing: false });
    closeTranscriptLine("input");
    markUserTurnEnd("text", { force: true });

    textMessage.value = "";
    matchTextDirection("text-message");
}

/**
 * Lets the message box grow with its text, up to five lines, and labels Enter
 * "Send" on phone keyboards. The textarea is in a shadow root, out of
 * styles.css's reach. Browsers without field-sizing (Safari before 26.2,
 * Firefox before 152) keep one line, which scrolls.
 */
async function setUpMessageBox() {
    const field = AppUI.getControl("text-message");
    await field?.updateComplete;
    const textarea = field?.shadowRoot?.querySelector("textarea");
    if (!textarea) return;
    textarea.enterKeyHint = "send";
    textarea.style.setProperty("field-sizing", "content");
    textarea.style.setProperty("max-height", "min(5lh, 25vh)");
}

/** Does what dir="auto" does for a native text box; Material's ignore it. */
function matchTextDirection(id) {
    const field = AppUI.getControl(id);
    if (!field) return;
    const rightToLeft = /^\P{L}*(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(field.value);
    field.textDirection = rightToLeft ? "rtl" : "";
}

// --- Audio Input Operations ---
function webRtcManagerIfActive() {
    return isWebRtcTransport() ? AppState.geminiLiveApi.webRtcManager : null;
}

function isMicOn() {
    const micBtn = AppUI.getElement("micBtn");
    return !!micBtn && !micBtn.hidden;
}

function isCameraOn() {
    const cameraBtn = AppUI.getElement("cameraBtn");
    return !!cameraBtn && !cameraBtn.hidden;
}

function showMicState(on) {
    if (on) AppUI.swap("micOffBtn", "micBtn");
    else AppUI.swap("micBtn", "micOffBtn");
    if (!on) refreshDeviceLists(); // The picked one may have come back while another was in use.
}

function showCameraState(on) {
    if (on) AppUI.swap("cameraOffBtn", "cameraBtn");
    else AppUI.swap("cameraBtn", "cameraOffBtn");
    if (!on) refreshDeviceLists(); // As in showMicState.
}

function showScreenState(on) {
    if (on) AppUI.swap("screenBtn", "stopScreenBtn");
    // With no share on, "Share screen" may be hidden for good (see the load handler).
    else if (!AppUI.isHidden("stopScreenBtn")) AppUI.swap("stopScreenBtn", "screenBtn");
}

/**
 * Why a getUserMedia/getDisplayMedia call failed, for an error dialog. Chrome's
 * OverconstrainedError has an empty message; the only exact constraint the app
 * sets is the picked deviceId, so it means that device is gone (e.g. unplugged).
 * Firefox's messages for a blocked or missing device are the specification's
 * ("The object can not be found here."). A NotReadableError means that a listed
 * device can't be opened, on Windows usually because another app is using it.
 * On an insecure page navigator.mediaDevices is missing, so the error is a
 * TypeError that says nothing useful.
 * @param {*} err
 * @param {"microphone" | "camera"} [device] What getUserMedia() was asked for.
 */
function deviceErrorReason(err, device) {
    if (window.isSecureContext === false) return INSECURE_PAGE_REASON;
    if (err.name === "OverconstrainedError") return "the selected device isn't available";
    if (device && err.name === "NotFoundError") return `no ${device} was found. Connect one and try again.`;
    if (device && err.name === "NotReadableError") {
        return `another app or tab may be using the ${device}. Turn it off there, or pick another one, then try again.`;
    }
    if (device && err.name === "NotAllowedError") {
        return (
            `access to the ${device} is blocked. Allow it in the browser's settings for this site ` +
            "(beside the page's address) and in the system's privacy settings, then try again."
        );
    }
    return errorReason(err);
}

/**
 * The deviceId constraint for the microphone or camera in a menu. Until the user
 * grants access (in Firefox, on every page load) the menu has no IDs: then it
 * prefers the device picked on an earlier visit, which may be gone.
 * @param {string} menuId
 * @returns {ConstrainDOMStringParameters | null} null for the browser's default.
 */
function pickedDevice(menuId) {
    const listed = AppUI.getValue(menuId);
    if (listed) return { exact: listed };
    const remembered = AppState.pickedDevices[menuId];
    return remembered ? { ideal: remembered } : null;
}

async function startAudioInput() {
    const attempt = ++AppState.micAttempt;
    const deviceId = pickedDevice("audioSource");
    try {
        const webRtcManager = webRtcManagerIfActive();
        if (webRtcManager) {
            await webRtcManager.startMicrophone(deviceId);
        } else {
            // Switching mics: keep the open WebSocket stream marked active
            // across disconnectMicrophone() and send what the old mic captured.
            if (AppState.liveAudioInputManager.processor && AppState.geminiLiveApi.isSetupComplete) {
                AppState.wsAudioStreamActive = true;
            }
            AppState.liveAudioInputManager.recordChunk();
            AppState.liveAudioInputManager.deviceId = deviceId;
            await AppState.liveAudioInputManager.updateAudioInterval(AppUI.getValue("audioInterval"));
            if (attempt !== AppState.micAttempt) return false;
            if (AppState.liveAudioInputManager.processor && AppState.geminiLiveApi.isSetupComplete) {
                AppState.wsAudioStreamActive = true;
            }
        }
        if (attempt !== AppState.micAttempt) return false;
        // E.g. a resume during a take fell back to WebSocket media.
        if (AppState.isRecording) muteMicWhileRecording();
        if (isMicOn()) {
            const stream = webRtcManager ? webRtcManager.micStream : AppState.liveAudioInputManager.stream;
            startMicLevelMeter(stream);
            watchMicMuted(stream);
        }
        // Device names are only visible once the user has granted access.
        refreshDeviceLists();
        return isMicOn();
    } catch (err) {
        if (attempt !== AppState.micAttempt) return false;
        console.error("Failed to start microphone:", err);
        AppUI.showModal(`Could not start the microphone: ${deviceErrorReason(err, "microphone")}`);
        // E.g. switching to another mic mid-turn: like turning the mic off,
        // this ends the turn, or it stays open with nothing being sent.
        endUserTurn();
        stopAudioInput();
        showMicState(false);
        return false;
    }
}

/**
 * Silences the session's mic while the branded-voice dialog records, or the model
 * would hear the reading as the user's turn and could answer into the recording.
 * A disabled track sends silence, which also ends a turn that was under way, and
 * needs no new permission prompt to come back.
 */
function muteMicWhileRecording() {
    const { webRtcManager } = AppState.geminiLiveApi;
    for (const stream of [AppState.liveAudioInputManager.stream, webRtcManager.micStream]) {
        if (!stream) continue;
        for (const track of stream.getAudioTracks()) track.enabled = !AppState.isRecording;
    }
}

/** The level meter is decorative: if the browser refuses it, the mic stays on without it. */
function startMicLevelMeter(stream) {
    // A start superseded while its permission prompt was open returns without
    // a stream; the newer start shows the meter once it has one.
    if (!stream) return;
    try {
        AppState.micLevelMeter.start(stream);
    } catch (err) {
        console.error("Could not start the microphone level meter:", err);
        AppUI.setHidden("micLevel", true); // After a mic switch, the old mic's meter still shows.
        return;
    }
    AppUI.setHidden("micLevel", false);
}

/**
 * Says so in the chat for as long as the system or the browser mutes the
 * microphone (a mute key, the sound settings, Safari's mic button): the track
 * stays live and sends silence. Firefox doesn't report the system's mute.
 * @param {MediaStream | null} stream
 */
function watchMicMuted(stream) {
    const track = stream?.getAudioTracks()[0];
    if (!track) return;
    const update = () => showMicMuted(track.muted);
    track.addEventListener("mute", update);
    track.addEventListener("unmute", update);
    update();
}

function showMicMuted(muted) {
    ChatState.micMutedLine?.remove();
    ChatState.micMutedLine = muted ? newPassingMessage(MIC_MUTED_MESSAGE) : null;
}

// With automatic activity detection the server ends a spoken turn after a
// stretch of quiet audio, so when WebSocket media stops mid-sentence it keeps
// waiting and the last words get no answer. audio_stream_end tells it the audio
// stopped; the buffered audio goes first. Over WebRTC the server sees the
// track stop, and with detection off endUserTurn()'s activity_end does this.
function endAudioStream() {
    const api = AppState.geminiLiveApi;
    if (!api.isSetupComplete || api.disableDetection || isWebRtcTransport() || !isMicOn()) return;
    if (!AppState.wsAudioStreamActive && !AppState.liveAudioInputManager.processor) return;
    AppState.liveAudioInputManager.recordChunk();
    api.sendAudioStreamEnd();
    AppState.wsAudioStreamActive = false;
}

function stopAudioInput() {
    AppState.micAttempt++;
    cancelTurnStart(); // A "Start speaking" waiting on this mic no longer owns a turn.
    endAudioStream();
    AppState.wsAudioStreamActive = false;
    AppState.micLevelMeter.stop();
    AppUI.setHidden("micLevel", true);
    showMicMuted(false);
    // Over WebRTC a stopped track sends nothing, so ACTIVITY_END may never come.
    showHearingUser(false);
    AppState.geminiLiveApi.webRtcManager.stopMicrophone();
    AppState.liveAudioInputManager.disconnectMicrophone();
}

function micBtnClick() {
    endUserTurn(); // Turning the mic off mid-turn ends the turn.
    stopAudioInput();
    showMicState(false);
}

function micOffBtnClick() {
    showMicState(true);
    startAudioInput();
}

const MIC_ENDED_MESSAGE =
    "The microphone stopped: it was unplugged or the browser's access to it was turned off. " +
    "Turn the mic back on to keep talking.";
const MIC_FAILED_MESSAGE =
    "The microphone stopped: the browser's audio processing for it failed. Turn the mic back on to keep talking.";
const MIC_MUTED_MESSAGE =
    "The microphone is muted by the system or the browser, so the model can't hear you. " +
    "Unmute it there to keep talking.";
const CAMERA_ENDED_MESSAGE =
    "The camera stopped: it was unplugged or the browser's access to it was turned off. " +
    "Turn the camera back on to keep sharing video.";
const MIC_AND_CAMERA_ENDED_MESSAGE =
    "The microphone and the camera stopped: they were unplugged or the browser's access to them was turned off. " +
    "Turn them back on to keep talking and sharing video.";
const CANVAS_BLOCKED_MESSAGE =
    "this browser's protection against fingerprinting keeps the page from reading pictures. " +
    "Click the picture icon in the address bar and allow the use of canvas image data.";

// The microphone's track ended, or its capture worklet failed, without the app
// stopping it: turn the mic off and say why.
function microphoneEnded(message = MIC_ENDED_MESSAGE) {
    if (!isMicOn()) return;
    micBtnClick();
    showDeviceEnded(message, CAMERA_ENDED_MESSAGE);
}

// Unplugging a webcam that has a microphone stops both: if the other device's
// message is still open, name both, or the user would only see the second.
function showDeviceEnded(message, otherMessage) {
    const dialog = /** @type {(HTMLElement & {open?: boolean}) | null} */ (AppUI.getElement("dialog"));
    const otherShown = dialog?.open && AppUI.getElement("dialogMessage")?.textContent === otherMessage;
    AppUI.showModal(otherShown ? MIC_AND_CAMERA_ENDED_MESSAGE : message);
}

// With automatic activity detection disabled, the server only knows where a
// spoken turn starts and ends from activity_start/activity_end messages.
function setUserTurnActive(active) {
    AppState.userTurnActive = active;
    AppUI.setText("turnBtn", active ? "Done speaking" : "Start speaking");
}

function cancelTurnStart() {
    AppState.turnAttempt++;
    AppState.turnStarting = false;
}

async function turnBtnClick() {
    if (AppState.userTurnActive) {
        endUserTurn();
        return;
    }
    if (AppState.turnStarting) return; // Already waiting for the microphone.
    const attempt = ++AppState.turnAttempt;
    AppState.turnStarting = true;
    try {
        if (!isMicOn()) {
            showMicState(true);
            const started = await startAudioInput();
            // The session ended, resumed, or the mic was stopped/switched during
            // the permission prompt; this click no longer owns the turn.
            if (attempt !== AppState.turnAttempt || !started) return;
        }
        // Over WebSocket, audio is sent every audioInterval ms; send what the mic
        // captured before the click first, or it arrives inside the turn.
        if (!isWebRtcTransport()) AppState.liveAudioInputManager.recordChunk();
        // The connection may be closing.
        if (!AppState.geminiLiveApi.sendVoiceActivityMessage(true)) {
            AppUI.showModal(notReadyMessage("speaking"));
            return;
        }
        setUserTurnActive(true);
        markUserSpeechStart(); // Also over the model; the server's echo may lag.
    } finally {
        if (attempt === AppState.turnAttempt) AppState.turnStarting = false;
    }
}

function endUserTurn() {
    if (!AppState.userTurnActive) return;
    // Over WebSocket, audio is sent every audioInterval ms; send what is
    // buffered first, or the end of the utterance arrives after activity_end.
    if (!isWebRtcTransport()) AppState.liveAudioInputManager.recordChunk();
    AppState.geminiLiveApi.sendVoiceActivityMessage(false);
    markUserTurnEnd("end of turn");
    setUserTurnActive(false);
}

// --- Video & Screen Capturing ---
function videoIntervalMs() {
    return parseIntervalMs(AppUI.getValue("videoInterval"), VIDEO_INTERVAL_MS);
}

// How long a pause ends the user's turn, in ms. The Live API refuses a session
// with more than the maximum; 0 leaves it to the server.
const END_PAUSE_MS = { min: 1, max: 2000, fallback: 0 };

// Replaces a typed interval with the one the app will use: clamped, or the
// default (blank if that is the server's) for a blank or unusable value.
function showIntervalUsed(field, limits) {
    field.value = String(parseIntervalMs(field.value, limits) || "");
}

async function startCameraCapture() {
    const attempt = ++AppState.videoAttempt;
    AppState.liveScreenManager.stopCapture();
    showScreenState(false);
    const camera = AppState.liveVideoManager;
    camera.stopWebcam();
    camera.deviceId = pickedDevice("cameraSource");
    camera.intervalMs = videoIntervalMs();
    try {
        // WebRTC sends the camera track itself; WebSocket sends JPEG frames.
        await camera.startWebcam({ sendFrames: !webRtcManagerIfActive() });
        if (attempt !== AppState.videoAttempt) return;
        // Re-check after the prompt: media may have fallen back to WebSocket
        // while the user answered it, so don't attach to a closed manager.
        const webRtcManager = webRtcManagerIfActive();
        if (webRtcManager) {
            await webRtcManager.attachVideoStream(camera.stream, { isCamera: true });
            if (attempt !== AppState.videoAttempt) return;
        }
        sendFramesIfWebSocket(camera);
        refreshDeviceLists();
    } catch (err) {
        if (attempt !== AppState.videoAttempt) return;
        console.error("Failed to start camera:", err);
        AppUI.showModal(`Could not start the camera: ${deviceErrorReason(err, "camera")}`);
        camera.stopWebcam();
        showCameraState(false);
        // The screen share or previous camera was stopped above; the WebRTC
        // sender still holds its ended track, and no "ended" event will come.
        const webRtcManager = webRtcManagerIfActive();
        if (webRtcManager) {
            webRtcManager.detachVideoStream();
        }
    }
}

async function startScreenCapture() {
    const screen = AppState.liveScreenManager;
    screen.intervalMs = videoIntervalMs();
    try {
        // False: the session ended or the camera started while the picker
        // was open, and the pick was dropped.
        if (!(await screen.startCapture({ sendFrames: !webRtcManagerIfActive() }))) return;
    } catch (err) {
        // NotAllowedError means the user closed the picker.
        if (err.name !== "NotAllowedError") {
            AppUI.showModal(`Could not share the screen: ${deviceErrorReason(err)}`);
        }
        return;
    }
    // Claim video ownership only after the user picks a screen, so cancelling
    // the picker doesn't invalidate a camera start already in flight.
    const attempt = ++AppState.videoAttempt;
    // The camera and the screen share the preview, so only one runs at a time.
    AppState.liveVideoManager.stopWebcam();
    showCameraState(false);
    showScreenState(true);
    // Re-check after the picker: media may have fallen back to WebSocket while
    // it was open, so don't attach to a closed manager.
    const webRtcManager = webRtcManagerIfActive();
    if (webRtcManager) {
        try {
            await webRtcManager.attachVideoStream(screen.stream);
        } catch (err) {
            if (attempt !== AppState.videoAttempt) return;
            console.error("Failed to attach screen share:", err);
            AppUI.showModal(`Could not share the screen: ${deviceErrorReason(err)}`);
            screen.stopCapture();
            showScreenState(false);
            // The camera stopped above may still sit on the WebRTC sender.
            const activeWebRtc = webRtcManagerIfActive();
            if (activeWebRtc) {
                activeWebRtc.detachVideoStream();
            }
            return;
        }
        if (attempt !== AppState.videoAttempt) return;
    }
    sendFramesIfWebSocket(screen);
}

// A start that began over WebRTC can finish after media fell back to the
// WebSocket (e.g. a resume during the prompt). The fallback's
// startSendingFrames() ran before this source had a stream, so start it here.
function sendFramesIfWebSocket(source) {
    if (!webRtcManagerIfActive()) source.startSendingFrames();
}

// A camera or screen track ended; stop the WebRTC sender if it was sending it,
// so the session (and a renegotiated one after resumption) doesn't keep it.
function stopSendingVideoTrack(track) {
    AppState.videoAttempt++;
    const { webRtcManager } = AppState.geminiLiveApi;
    if (webRtcManager.videoTrack === track) {
        webRtcManager.detachVideoStream();
    }
}

function cameraBtnClick() {
    AppState.videoAttempt++;
    const webRtcManager = webRtcManagerIfActive();
    if (webRtcManager) {
        webRtcManager.detachVideoStream();
    }
    AppState.liveVideoManager.stopWebcam();
    showCameraState(false);
}

function cameraOffBtnClick() {
    showCameraState(true);
    startCameraCapture();
}

function screenShareBtnClick() {
    startScreenCapture();
}

function stopScreenBtnClick() {
    AppState.videoAttempt++;
    const webRtcManager = webRtcManagerIfActive();
    if (webRtcManager) {
        webRtcManager.detachVideoStream();
    }
    AppState.liveScreenManager.stopCapture();
    showScreenState(false);
}

function newCameraSelected() {
    AppState.liveVideoManager.deviceId = pickedDevice("cameraSource");
    if (isCameraOn()) {
        startCameraCapture();
    }
}

function newMicSelected() {
    AppState.liveAudioInputManager.deviceId = pickedDevice("audioSource");
    if (isMicOn()) {
        cancelTurnStart();
        startAudioInput();
    }
}

/**
 * Plays the model through the speaker in the menu: the video element plays avatars
 * and everything over WebRTC, the audio player the rest.
 */
async function useSelectedSpeaker() {
    const selected = AppUI.getValue("speaker");
    const sinkId = !selected || selected === "default" ? "" : selected;
    const player = AppState.liveAudioOutputManager;
    if (sinkId === player.sinkId) return;
    try {
        await Promise.all([player.setSpeaker(sinkId), getAvatarVideoElement()?.setSinkId(sinkId)]);
    } catch (err) {
        console.error("Failed to switch the speaker:", err);
        AppUI.showModal(`Could not switch the speaker: ${deviceErrorReason(err)}`);
    }
}

/** Chrome and Edge on computers can. Firefox and Safari can't for the audio player. */
function canPickSpeaker() {
    const player = window.AudioContext?.prototype;
    return Boolean(player && "setSinkId" in player && getAvatarVideoElement()?.setSinkId);
}

// --- Device Enumeration ---
async function getAvailableDevices(deviceType, fallbackName) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return [];
    }
    try {
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        return allDevices
            .filter((device) => device.kind === deviceType)
            .map((device, index) => ({
                id: device.deviceId,
                // Labels (and IDs) are blank until the user grants access.
                name: device.label || `${fallbackName} ${index + 1}`,
            }));
    } catch (error) {
        console.error("Error enumerating media devices:", error);
        return [];
    }
}

/** @param {string} value */
function newSelectOption(value, text = "") {
    const option = /** @type {FormControl} */ (document.createElement("md-select-option"));
    option.value = value;
    const headline = document.createElement("div");
    headline.slot = "headline";
    headline.textContent = text;
    option.appendChild(headline);
    return option;
}

/**
 * @param {{id: string, name: string}[]} allOptions
 * @param {FormControl | null} selectElement
 * @param {MediaStream | null | undefined} stream - The running capture, if any.
 */
function setMaterialSelect(allOptions, selectElement, stream) {
    if (!selectElement) return;
    // Show the device in use: the first start asks for none by ID, and the
    // user may pick any of them in the browser's prompt. Otherwise show the
    // picked one, which may have been plugged in only now, or keep the current
    // one if it still exists, or show the first.
    const idInUse = stream?.getTracks()[0]?.getSettings().deviceId;
    const inUse = allOptions.find((o) => o.id === idInUse);
    const picked = allOptions.find((o) => o.id === AppState.pickedDevices[selectElement.id]);
    // No ID in the menu yet, so the browser was asked to prefer the picked one:
    // the user chose another in its prompt.
    if (inUse && picked && inUse !== picked && !selectElement.value) {
        AppState.pickedDevices[selectElement.id] = inUse.id;
        saveSettings();
    }
    const selected = inUse || picked || allOptions.find((o) => o.id === selectElement.value) || allOptions[0];
    const selectedId = selected ? selected.id : "";
    // Keep the options that are still listed: replacing them closes an open menu
    // in Chrome, and drops its keyboard focus in Firefox.
    const unlisted = /** @type {FormControl[]} */ ([...selectElement.children]);
    const listed = allOptions.map(({ id, name }) => {
        const index = unlisted.findIndex((o) => o.value === id);
        const option = index < 0 ? newSelectOption(id) : unlisted.splice(index, 1)[0];
        const headline = /** @type {Element} */ (option.firstElementChild);
        if (headline.textContent !== name) headline.textContent = name; // Secure against XSS
        return option;
    });
    unlisted.forEach((option) => option.remove());
    listed.forEach((option, i) => {
        const current = selectElement.children[i];
        if (option !== current) selectElement.insertBefore(option, current ?? null);
    });
    selectNewOption(selectElement, selectedId);
}

/**
 * Selects an option that was only just added.
 * @param {FormControl} selectElement
 * @param {string} value
 */
function selectNewOption(selectElement, value) {
    // The select registers new options asynchronously; setting its value
    // after that updates the displayed text too.
    selectElement.value = value;
    requestAnimationFrame(() => {
        if (selectElement.value === value) selectElement.value = value;
    });
}

async function refreshDeviceLists() {
    // Plugging in a headset fires several device changes; a slow enumeration
    // from an earlier one must not replace the list a later one read.
    const attempt = ++AppState.deviceListAttempt;
    const [cameras, mics, speakers] = await Promise.all([
        getAvailableDevices("videoinput", "Camera"),
        getAvailableDevices("audioinput", "Microphone"),
        canPickSpeaker() ? getAvailableDevices("audiooutput", "Speaker") : [],
    ]);
    if (attempt !== AppState.deviceListAttempt) return;
    const mic =
        webRtcManagerIfActive()?.micStream ||
        AppState.liveAudioInputManager.stream ||
        AppState.mediaRecorder?.stream; // A branded voice being recorded.
    setMaterialSelect(cameras, AppUI.getControl("cameraSource"), AppState.liveVideoManager.stream);
    setMaterialSelect(mics, AppUI.getControl("audioSource"), mic);
    setMaterialSelect(speakers, AppUI.getControl("speaker"), null);
    AppUI.setHidden("speaker", !speakers.some((speaker) => speaker.id)); // No IDs before the user allows the mic.
    useSelectedSpeaker(); // The selected one may be gone: the menu is back at the default then.
}

// --- App Lifecycle Handlers (Connect / Disconnect) ---
const CONNECTION_ANNOUNCEMENTS = {
    disconnected: "Disconnected.",
    connecting: "Connecting.",
    connected: "Connected.",
};
let lastConnectionAnnouncement = "";

/**
 * Tells screen readers about a connection change; the badges only change visibility.
 * "Model speaking" counts as connected: announcing every model turn would
 * talk over the model.
 */
function announceConnectionStatus(status) {
    const text = CONNECTION_ANNOUNCEMENTS[status === "speaking" ? "connected" : status];
    if (!text || text === lastConnectionAnnouncement) return;
    lastConnectionAnnouncement = text;
    announce(text);
}

/** Downloads the avatar video of the session that ended, if it was recorded. */
function saveAvatarRecordings() {
    const recordings = AppState.liveVideoOutputManager.getRecordings();
    const stamp = Date.now();
    if (recordings.length === 1) {
        downloadBlob(recordings[0], `received_video_${stamp}.mp4`);
    } else if (recordings.length > 1) {
        // Several automatic downloads trigger the browser's
        // "download multiple files" prompt; offer links instead.
        ChatState.savedVideoLinks = recordings.map((blob, i) => {
            const link = document.createElement("a");
            link.href = URL.createObjectURL(blob);
            link.download = `received_video_${stamp}_part${i + 1}.mp4`;
            link.textContent = `part ${i + 1}`;
            return link;
        });
        // Not newSystemMessage: collapsing into an earlier such
        // line would replace its text, links included.
        const line = addMessageToChat(
            "Download the avatar video before you connect again or leave the page:",
            "system",
            ChatState.savedVideoLinks.flatMap((link) => [" ", link])
        );
        if (line) line.dataset.passing = ""; // A reload loses the links.
    }
    AppState.liveVideoOutputManager.clearRecordedChunks();
}

function setAppStatus(status) {
    announceConnectionStatus(status);
    AppUI.setHidden("disconnected", true);
    AppUI.setHidden("connecting", true);
    AppUI.setHidden("connected", true);
    AppUI.setHidden("speaking", true);

    switch (status) {
        case "disconnected":
            AppUI.setHidden("disconnected", false);
            AppUI.setSoftDisabled("connectBtn", false);
            AppUI.setSoftDisabled("disconnectBtn", true);
            AppUI.setSoftDisabled("resetSettingsBtn", false);
            setHandleReadOnly(false);

            saveAvatarRecordings();
            break;
        case "connecting":
            AppUI.setHidden("connecting", false);
            AppUI.setSoftDisabled("connectBtn", true);
            // Disconnect cancels a connect that is taking too long.
            AppUI.setSoftDisabled("disconnectBtn", false);
            // The settings describe the session until it ends.
            AppUI.setSoftDisabled("resetSettingsBtn", true);
            // It shows during a resume, when no turn can start yet.
            AppUI.setSoftDisabled("turnBtn", true);
            break;
        case "connected":
            AppUI.setHidden("connected", false);
            AppUI.setSoftDisabled("turnBtn", false);
            AppUI.setSoftDisabled("connectBtn", true);
            AppUI.setSoftDisabled("disconnectBtn", false);
            break;
        case "speaking":
            AppUI.setHidden("speaking", false);
            break;
        default:
            break;
    }
}

/** Frees the last session's saved-video blobs; their links become plain text. */
function releaseSavedVideoLinks() {
    for (const link of ChatState.savedVideoLinks) {
        URL.revokeObjectURL(link.href);
        link.removeAttribute("href");
        link.removeAttribute("download");
        link.textContent += " (expired)";
    }
    ChatState.savedVideoLinks = [];
}

// A translator has no turns, by the docs, so none may end: after this long without output, it isn't speaking.
const TRANSLATION_PAUSE_MS = 1500;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let translationPauseTimer;

/** Switches between the "connected" and "model speaking" badges. */
function setModelSpeaking(speaking) {
    if (isTranslator()) {
        clearTimeout(translationPauseTimer);
        if (speaking) translationPauseTimer = setTimeout(() => setModelSpeaking(false), TRANSLATION_PAUSE_MS);
    }
    const connected = !AppUI.isHidden("connected");
    const speakingNow = !AppUI.isHidden("speaking");
    if (speaking && connected) {
        setAppStatus("speaking");
    } else if (!speaking && speakingNow) {
        setAppStatus("connected");
    }
}

/**
 * Shows "hearing you" while the server's voice activity detection hears speech,
 * so the user can tell their microphone reaches the model even with input
 * transcription off. Not announced: it would talk over the user.
 */
function showHearingUser(hearing) {
    AppUI.setHidden("hearing", !hearing);
}

function setMediaButtonsEnabled(enabled) {
    for (const id of ["micOffBtn", "cameraOffBtn", "screenBtn"]) {
        const element = AppUI.getElement(id);
        /** @type {FormControl | null} */
        const iconBtn = element && element.querySelector("md-filled-icon-button");
        // A translator only listens.
        if (iconBtn) iconBtn.softDisabled = !enabled || (isTranslator() && id !== "micOffBtn");
    }
}

/**
 * Tears down media and UI state when a session ends, for whatever reason. The
 * resumption handle stays in its field, so Connect continues a conversation
 * that an error or the idle timeout ended; Disconnect takes it out.
 */
function endSession() {
    stopGoAwayTimer();
    AppState.geminiLiveApi.disconnect();
    abortPendingFunctionCalls("disconnected");
    stopAudioInput();
    AppState.videoAttempt++;
    AppState.liveVideoManager.stopWebcam();
    AppState.liveScreenManager.stopCapture();
    showMicState(false);
    showCameraState(false);
    showScreenState(false);
    setMediaButtonsEnabled(false);
    stopConnectionTimer();
    letScreenSleep();
    window.removeEventListener("beforeunload", askBeforeLeaving);
    AppUI.setText("connection-age", "--");
    AppUI.setHidden("turnBtnWrap", true);
    setUserTurnActive(false); // stopAudioInput() already cancelled any pending turn start.
    resetLatencyTurn(); // Or a later reload says again that the turn was cut off.
    closeTranscriptLine("input");
    closeTranscriptLine("output");
    AppState.liveAudioOutputManager.close();
    // Before resetPlayer(), which discards the recorded video this saves.
    setAppStatus("disconnected");
    AppState.liveVideoOutputManager.resetPlayer();
}

function connectBtnClick() {
    setAppStatus("connecting");
    console.log("Connecting...");
    AppState.settingNoteShown = false;
    releaseSavedVideoLinks();
    // Runs inside the click, so the browser's autoplay policy allows audio.
    // Safari also needs play() on the video element during the click, or it
    // refuses to start the avatar's sound when the stream arrives later.
    AppState.liveAudioOutputManager.resume();
    const avatarVideo = getAvatarVideoElement();
    if (avatarVideo) {
        avatarVideo.muted = false;
        avatarVideo.play().catch(() => {}); // No source yet; this only unlocks.
    }
    // Safari refuses the first wake lock from 5 s after the click, which a slow
    // connection can take, but not later ones.
    keepScreenOn();
    // Chrome may not report that a speaker is gone (seen on Linux), and a video
    // that starts on a missing one stays silent, even once switched.
    refreshDeviceLists();
    AppUI.setText("usage-tokens", "--");
    AppUI.setText("response-latency", "--");
    AppUI.setText("server-session-id", "--");

    // The backend normalizes the location for the host; use the same value in
    // the model URI, and to tell whether it serves the model.
    const locationInput = AppUI.getControl("location");
    if (locationInput) locationInput.value = locationInput.value.trim().toLowerCase();
    syncWithModel();

    let transportMode = AppUI.getValue("transportMode", "webrtc");
    if (
        isWebSocketOnlyEnvironment(AppUI.getValue("envApiHost")) &&
        transportMode === "webrtc"
    ) {
        transportMode = "websocket";
        const transportSelect = AppUI.getControl("transportMode");
        if (transportSelect) {
            transportSelect.value = "websocket";
        }
        newSystemMessage("The prod environment doesn't support WebRTC, so media uses the WebSocket.");
    }
    // Firefox has a setting that removes it, which Tor Browser uses.
    const noWebRtc = typeof RTCPeerConnection === "undefined";
    if (transportMode === "webrtc" && (noWebRtc || AppState.webRtcBlocked)) {
        transportMode = "websocket";
        newSystemMessage(
            noWebRtc
                ? "WebRTC is turned off in this browser, so media uses the WebSocket."
                : "WebRTC couldn't connect earlier, so media uses the WebSocket. " +
                  "To try WebRTC again, pick it in the Transport menu and reconnect."
        );
    }
    AppState.geminiLiveApi.setTransportMode(transportMode);
    AppUI.setText(
        "active-transport",
        transportMode === "webrtc" ? "WebRTC" : "WebSocket"
    );
    AppUI.setText(
        "webrtc-state",
        transportMode === "webrtc" ? "negotiating" : "n/a"
    );

    AppState.liveVideoOutputManager.recordingEnabled = AppUI.getChecked("saveAvatarVideo");
    if (transportMode === "websocket") {
        AppState.liveVideoOutputManager.initMediaSource();
    }

    const translator = isTranslationModelPicked();
    if (translator) {
        newSystemMessage(
            `${TRANSLATION_MODEL} translates what you say into ${languageName(AppUI.getValue("translatorLanguage"))}. ` +
            "To change the language or the voice, pick it under Translation and reconnect."
        );
    }
    let answerType = translator ? "AUDIO" : getSelectedResponseModality();
    if (answerType === "VIDEO" && AppUI.getValue("liveApiModel") === NATIVE_AUDIO_MODEL) {
        answerType = "AUDIO";
        newSystemMessage(`${NATIVE_AUDIO_MODEL} has no avatar, so it answers with audio only.`);
    }
    if (transportMode === "webrtc" && answerType === "VIDEO" && AppUI.getChecked("saveAvatarVideo")) {
        newSystemMessage(
            "The avatar video can't be saved over WebRTC. " +
            "To save it, pick WebSocket in the Transport menu and reconnect."
        );
    }
    // The Live API refuses TEXT, so a text answer is the transcript of an audio one.
    const textAnswers = answerType === "TEXT";
    AppState.geminiLiveApi.textAnswers = textAnswers;
    AppState.geminiLiveApi.responseModalities = [textAnswers ? "AUDIO" : answerType];
    AppState.geminiLiveApi.systemInstructions = AppUI.getValue("systemInstructions");

    AppState.geminiLiveApi.setModel(AppUI.getValue("liveApiModel"));
    AppState.geminiLiveApi.setTranscript(
        AppUI.getChecked("inputTranscript"),
        AppUI.getChecked("outputTranscript") || textAnswers
    );
    AppState.geminiLiveApi.setResumption(
        AppUI.getChecked("resumption") && !translator,
        AppUI.getValue("handle")
    );
    setHandleReadOnly(AppState.geminiLiveApi.enableSessionResumption);
    AppState.geminiLiveApi.setContextCompression(AppUI.getChecked("contextCompression"));
    saveHandle(); // If it's empty now, a reload mustn't bring back an older one.
    saveUploadsLost();
    AppState.geminiLiveApi.setBitrates(
        AppUI.getValue("audioBitrate"),
        AppUI.getValue("videoBitrate")
    );
    AppState.geminiLiveApi.setVoice(
        AppUI.getValue(translator ? "translatorVoice" : "voiceName"),
        AppUI.getValue("voiceLocale")
    );
    AppState.geminiLiveApi.setVad(
        AppUI.getChecked("disableInterruption"),
        AppUI.getChecked("disableDetection") && !translator,
        AppUI.getValue("startSensitivity"),
        AppUI.getValue("endSensitivity"),
        parseIntervalMs(AppUI.getValue("endPause"), END_PAUSE_MS)
    );
    AppState.geminiLiveApi.setCustomVoice(AppState.customVoiceBase64);
    AppState.geminiLiveApi.setCustomizedAvatar(AppState.customAvatar.image, AppState.customAvatar.mimeType);
    AppState.geminiLiveApi.setFunctionCall(AppState.functionCallDefinition);
    AppState.geminiLiveApi.toolBehavior = AppUI.getValue("toolBehavior", "BLOCKING");
    AppState.geminiLiveApi.fcScheduling = AppUI.getValue("fcScheduling", "WHEN_IDLE");
    AppState.geminiLiveApi.setProactiveVideo(AppUI.getChecked("proactiveVideo"));
    AppState.geminiLiveApi.setAffectiveDialog(AppUI.getChecked("affectiveDialog"));
    AppState.geminiLiveApi.setS2ST(
        AppUI.getChecked("enableS2ST"),
        AppUI.getValue(translator ? "translatorLanguage" : "s2stTargetLanguage"),
        AppUI.getChecked("echoTargetLanguage")
    );
    AppState.geminiLiveApi.setLocation(AppUI.getValue("location"));
    AppState.geminiLiveApi.setApiHost(AppUI.getValue("envApiHost"));
    AppState.geminiLiveApi.googleSearchEnabled = AppUI.getChecked("enableGoogleSearch");

    AppState.geminiLiveApi.onConnectionStarted = () => {
        setMediaButtonsEnabled(true);
        AppUI.setHidden("turnBtnWrap", !AppState.geminiLiveApi.disableDetection);
        setAppStatus("connected");
        window.addEventListener("beforeunload", askBeforeLeaving);
    };
    AppState.geminiLiveApi.connect();
}

function disconnectBtnClick() {
    // Branded voices and function declarations stay for the next connection;
    // their own controls remove them.
    const api = AppState.geminiLiveApi;
    // A session that continued a conversation may not have a newer handle yet.
    // A Connect that is cancelled before its setup leaves the field as it was.
    const continued = api.isSetupComplete && api.enableSessionResumption ? api.resumptionHandle : "";
    const handle = api.latestResumptionHandle || continued;
    endSession();
    // The next Connect starts a new conversation unless the user pastes the
    // handle back in, so keep it where they can find it.
    const handleInput = AppUI.getControl("handle");
    if (handle && handleInput) {
        newSystemMessage(`To resume this conversation later, enter this handle in Advanced Settings: ${handle}`);
        handleInput.value = "";
    }
    saveHandle(); // The conversation is over, so a reload doesn't bring it back.
}

// --- Branded Voice / Reference Voice Modal Operations ---
// The page behind the branded-voice dialog; inert while it's open, so Tab
// and screen readers stay in the dialog.
const MODAL_BACKGROUND_IDS = ["appHeader", "appContainer"];

function isModalOpen() {
    const modal = AppUI.getElement("brandedVoiceModal");
    return Boolean(modal && modal.style.display === "flex");
}

/** @param {boolean} open */
function setModalOpen(open) {
    const modal = AppUI.getElement("brandedVoiceModal");
    if (!modal || open === isModalOpen()) return;
    modal.style.display = open ? "flex" : "none";
    for (const id of MODAL_BACKGROUND_IDS) {
        const element = AppUI.getElement(id);
        if (element) element.inert = open;
    }
    // The button that opened it, which has no focus to restore in Safari: a click doesn't give it any there.
    if (!open) AppUI.getElement("createVoiceBtn")?.focus();
}

function openModal() {
    setModalOpen(true);

    const nameInput = AppUI.getControl("newVoiceName");
    if (nameInput) {
        nameInput.value = "";
        nameInput.focus();
    }

    resetRecordButton();

    setRecording(false);
}

function setRecording(recording) {
    const changed = recording !== AppState.isRecording;
    AppState.isRecording = recording;
    if (recording) endUserTurn(); // Before the mute, which would leave the turn open and silent.
    muteMicWhileRecording();
    if (changed) muteModelWhileRecording();
}

/** Silences the model during a take, or the microphone could pick it up from the speakers. */
function muteModelWhileRecording() {
    AppState.liveAudioOutputManager.setMuted(AppState.isRecording);
    const avatarVideo = getAvatarVideoElement(); // Also plays WebRTC audio.
    if (!avatarVideo) return;
    if (AppState.isRecording) AppState.avatarWasMuted = avatarVideo.muted;
    avatarVideo.muted = AppState.isRecording || AppState.avatarWasMuted;
}

/** Shows the Record button ready for a new take. */
function resetRecordButton() {
    AppUI.setDisabled("recordButton", false);
    AppUI.setAriaDisabled("recordButton", false);
    AppUI.setButtonWithIcon("recordButton", "mic", "Record reference voice");
    AppUI.setText("recordTime", "");
    AppUI.setText("recordStatus", "");
}

function closeModal() {
    setModalOpen(false);
    // Closing the dialog abandons a recording in progress, or one still
    // waiting for the microphone.
    AppState.recordingAttempt++;
    const cancel = AppState.cancelRecording;
    AppState.cancelRecording = null;
    if (cancel) cancel();
    setRecording(false);
}

function recordedSeconds() {
    return (performance.now() - AppState.recordingStartTime) / 1000;
}

async function handleRecordClick() {
    if (AppState.isRecording) {
        // Works even if the name box has since been cleared. It is shown as
        // unavailable until the take is long enough.
        if (recordedSeconds() >= MIN_VOICE_SAMPLE_S) stopRecording();
    } else {
        const nameInput = AppUI.getControl("newVoiceName");
        const voiceName = nameInput ? nameInput.value.trim() : "";
        if (voiceName === "") {
            AppUI.showModal("Please enter a name for the reference voice.");
            if (nameInput) nameInput.focus();
            return;
        }

        /** @type {MediaStream | null} */
        let stream = null;
        /** @type {MediaRecorder | null} */
        let recorder = null;
        /** @type {number | undefined} */
        let timer;
        /** @type {(() => void) | null} */
        let cancel = null;
        // A second click while the first waits for the microphone supersedes it.
        const attempt = ++AppState.recordingAttempt;
        const deviceId = pickedDevice("audioSource");
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: deviceId ? { deviceId } : true,
            });
            if (attempt !== AppState.recordingAttempt) {
                // The dialog was closed, or Record clicked again, meanwhile.
                stream.getTracks().forEach((track) => track.stop());
                return;
            }
            // Let the browser choose the format (Safari records audio/mp4,
            // not WAV or WebM); toVoiceSample() decodes whatever it is.
            recorder = new MediaRecorder(stream);
            AppState.mediaRecorder = recorder;
            // Kept local to this take so an older recorder's async ondataavailable
            // / onstop can neither mix chunks into nor clear a newer take.
            /** @type {Blob[]} */
            const chunks = [];
            let cancelled = false;
            let reachedLimit = false;
            const activeRecorder = recorder;
            cancel = () => {
                cancelled = true;
                activeRecorder.stop();
            };
            AppState.cancelRecording = cancel;

            recorder.ondataavailable = (event) => {
                chunks.push(event.data);
            };

            recorder.onstop = async () => {
                // Release the microphone; otherwise the browser keeps showing
                // it as in use.
                activeRecorder.stream.getTracks().forEach((track) => track.stop());
                clearInterval(timer);
                if (AppState.cancelRecording === cancel) AppState.cancelRecording = null;
                if (AppState.mediaRecorder === activeRecorder) AppState.mediaRecorder = null;
                // Closing the dialog while the take is stopping or processing
                // abandons it, and the dialog may since hold a newer recording,
                // which the closeModal()/resetRecordButton() below would stop or overwrite.
                const abandoned = () => attempt !== AppState.recordingAttempt;
                if (cancelled || abandoned()) {
                    chunks.length = 0;
                    return;
                }
                // Stop and the sample limit end the take through stopRecording();
                // otherwise the microphone's track ended (unplugged, or access
                // turned off) and the recorder stopped by itself.
                const micEnded = AppState.isRecording;
                if (micEnded) showRecordingProcessing();
                const audioBlob = new Blob(chunks, { type: activeRecorder.mimeType });
                chunks.length = 0;
                try {
                    // The encoder can add a few milliseconds past the limit.
                    const { base64, durationS } = await toVoiceSample(await audioBlob.arrayBuffer());
                    if (abandoned()) return;
                    const micStopped = micEnded
                        ? `The microphone stopped after ${durationS.toFixed(1)} s: it was unplugged or ` +
                          "the browser's access to it was turned off. "
                        : "";
                    if (micEnded && durationS < MIN_VOICE_SAMPLE_S) {
                        // Stop refuses takes this short too; keep the name for another take.
                        resetRecordButton();
                        AppUI.showModal(
                            micStopped +
                            `A recording of at least ${MIN_VOICE_SAMPLE_S} seconds is required, so this one ` +
                            "was discarded. Check the microphone and record again."
                        );
                        return;
                    }
                    // The name may have been corrected during the take.
                    const name = nameInput?.value.trim() || voiceName;
                    addBrandedVoice(name, base64);
                    // Close first, so the message dialog returns focus to the page.
                    closeModal();
                    AppUI.showModal(
                        (reachedLimit ? `Recording stopped at the ${MAX_VOICE_SAMPLE_S} s limit. ` : "") +
                        micStopped +
                        `New branded voice "${name}" has been created and selected. ` +
                        "It applies from the next connection."
                    );
                } catch (error) {
                    console.error("Could not process the recording:", error);
                    if (abandoned()) return;
                    resetRecordButton();
                    AppUI.showModal(`Could not process the recording: ${errorReason(error)}`);
                }
            };

            recorder.start();
            AppState.recordingStartTime = performance.now();
            setRecording(true);
            refreshDeviceLists(); // This can be the first time the user allows the microphone.

            AppUI.setButtonWithIcon("recordButton", "stop", "Stop Recording");
            AppUI.setAriaDisabled("recordButton", true);
            AppUI.setText("recordStatus", `Recording. You can stop after ${MIN_VOICE_SAMPLE_S} seconds.`);
            let canStop = false;
            const showTime = () => {
                if (attempt !== AppState.recordingAttempt || !AppState.isRecording) return;
                const seconds = recordedSeconds();
                if (seconds >= MAX_VOICE_SAMPLE_S) {
                    // Stop here rather than refuse the whole recording once the user stops it.
                    reachedLimit = true;
                    stopRecording();
                    return;
                }
                AppUI.setText("recordTime", `${Math.floor(seconds)} s of ${MAX_VOICE_SAMPLE_S}`);
                if (!canStop && seconds >= MIN_VOICE_SAMPLE_S) {
                    canStop = true;
                    AppUI.setAriaDisabled("recordButton", false);
                    AppUI.setText("recordStatus", "Recording. You can stop now."); // Once: it is read out.
                }
            };
            showTime();
            timer = setInterval(showTime, 100);
            // In a short window the time and Stop can be below the dialog's view.
            const controls = AppUI.getElement("recordControls");
            if (controls) controls.scrollIntoView({ block: "nearest" });
        } catch (error) {
            console.error("Could not start the reference voice recording:", error);
            if (cancel && AppState.cancelRecording === cancel) AppState.cancelRecording = null;
            if (recorder && AppState.mediaRecorder === recorder) AppState.mediaRecorder = null;
            if (stream) stream.getTracks().forEach((track) => track.stop());
            if (attempt !== AppState.recordingAttempt) return;
            AppUI.showModal(`Could not start recording: ${deviceErrorReason(error, "microphone")}`);
        }
    }
}

/** Stops the voice recording in progress; its onstop handler processes it. */
function stopRecording() {
    if (AppState.mediaRecorder) {
        AppState.mediaRecorder.stop();
    }
    showRecordingProcessing();
}

/** The take is over; its onstop handler is processing it. */
function showRecordingProcessing() {
    AppUI.setDisabled("recordButton", true);
    AppUI.setText("recordTime", "");
    AppUI.setText("recordStatus", "Processing recorded sample...");
    AppUI.setButtonWithIcon("recordButton", "hourglass_empty", "Processing...");

    setRecording(false);
}

function bufferToWave(abuffer) {
    const numOfChan = abuffer.numberOfChannels;
    const length = abuffer.length * numOfChan * 2 + 44;
    const buffer = new ArrayBuffer(length);
    const view = new DataView(buffer);
    const channels = [];
    let i;
    let sample;
    let offset = 0;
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
    setUint32(abuffer.sampleRate);
    setUint32(abuffer.sampleRate * 2 * numOfChan); // avg. bytes/sec
    setUint16(numOfChan * 2); // block-align
    setUint16(16); // 16-bit

    setUint32(0x61746164); // "data" - chunk
    setUint32(length - pos - 4); // chunk length

    // write interleaved data
    for (i = 0; i < abuffer.numberOfChannels; i++) {
        channels.push(abuffer.getChannelData(i));
    }

    while (pos < length) {
        for (i = 0; i < numOfChan; i++) {
            sample = Math.max(-1, Math.min(1, channels[i][offset])); // clamp
            sample = (sample < 0 ? sample * 32768 : sample * 32767) | 0;
            view.setInt16(pos, sample, true);
            pos += 2;
        }
        offset++;
    }

    return new Blob([view], { type: "audio/wav" });
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.style.display = "none";
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
}

function toggleSchedulingDisable() {
    AppUI.setSelectDisabled("fcScheduling", AppUI.getValue("toolBehavior") === "BLOCKING");
}

/** The setup has one language: the target language while the model translates, else the voice's locale. */
function syncLanguageMenus() {
    const translates = AppUI.getChecked("enableS2ST");
    AppUI.setSelectDisabled("s2stTargetLanguage", !translates);
    AppUI.setSelectDisabled("voiceLocale", translates || isTranslationModelPicked());
}

/** The setup has one voice, the branded one if there is one, and bitrates only for an avatar. */
function syncOutputSettings() {
    const translator = isTranslationModelPicked();
    AppUI.setSelectDisabled("voiceName", translator || AppState.customVoiceBase64 !== "");
    const hasAvatar = !translator && AppUI.getValue("liveApiModel") !== NATIVE_AUDIO_MODEL;
    const disabled = !hasAvatar || getSelectedResponseModality() !== "VIDEO";
    for (const id of ["audioBitrate", "videoBitrate"]) AppUI.setSelectDisabled(id, disabled);
}

/** These tune the server's detection of speech, so they have no effect without it. */
function syncDetectionSettings() {
    const disabled = AppUI.getChecked("disableDetection");
    for (const id of ["startSensitivity", "endSensitivity", "endPause"]) AppUI.setSelectDisabled(id, disabled);
}

function toggleAvatarMode() {
    const isChecked = AppUI.getChecked("enableAvatarMode", true);
    const videoContainer = AppUI.getElement("video-preview-container");
    if (!videoContainer) return;

    if (isChecked) {
        videoContainer.classList.add("avatar-mode");
    } else {
        videoContainer.classList.remove("avatar-mode");
    }
}

// --- Expose Public HTML Interface on Global Window Scope ---
// Top-level functions are already properties of window; the consts aren't.
Object.assign(window, { AppState, AppUI });
