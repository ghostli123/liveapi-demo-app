// @ts-check
/* global G3RtcWebRtcManager -- from live-media-manager.js (see index.html) */
/* exported GeminiLiveAPI, randomId, errorReason, TRANSLATION_MODEL, NATIVE_AUDIO_MODEL */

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
        const field = (obj, camel, snake) => obj?.[camel] ?? obj?.[snake];
        const str = (value) => (typeof value === "string" ? value : "");
        const list = (value) => (Array.isArray(value) ? value : []);

        const setupComplete = field(raw, "setupComplete", "setup_complete");
        if (setupComplete) {
            const rtc = field(setupComplete, "rtcSetupComplete", "rtc_setup_complete");
            add("SETUP COMPLETE", "", {
                answerSdp: str(field(rtc, "answerSdp", "answer_sdp")),
                sessionId: str(field(setupComplete, "sessionId", "session_id")),
            });
        }

        const toolCall = field(raw, "toolCall", "tool_call");
        const functionCalls = list(field(toolCall, "functionCalls", "function_calls")).filter(
            (call) =>
                call &&
                typeof call === "object" &&
                !Array.isArray(call) &&
                typeof call.name === "string" &&
                call.name.trim().length > 0
        );
        if (functionCalls.length) {
            add("FUNCTION_CALL", functionCalls);
        }
        const cancellation = field(raw, "toolCallCancellation", "tool_call_cancellation");
        if (cancellation) {
            add("FUNCTION_CALL_CANCELLATION", list(cancellation.ids));
        }

        if (field(raw, "voiceActivityDetectionSignal", "voice_activity_detection_signal")) {
            add("VAD_SIGNAL");
        }
        // The server's voice activity detection: {type: "ACTIVITY_START" or
        // "ACTIVITY_END", audioOffset: "20.640s"}, also echoed for the client's
        // own activity_start/activity_end when automatic detection is off.
        const voiceActivity = field(raw, "voiceActivity", "voice_activity");
        const activityType = str(voiceActivity?.type);
        if (activityType) {
            add("VOICE_ACTIVITY", activityType, {
                audioOffset: str(field(voiceActivity, "audioOffset", "audio_offset")),
            });
        }

        const content = field(raw, "serverContent", "server_content");
        if (content) {
            if (field(content, "generationStarted", "generation_started")) {
                add("GENERATION_STARTED");
            }
            const inputTranscription = field(content, "inputTranscription", "input_transcription");
            if (inputTranscription) {
                add("INPUT_TRANSCRIPTION", str(inputTranscription.text), {
                    finished: !!inputTranscription.finished,
                });
            }
            for (const part of list(field(content, "modelTurn", "model_turn")?.parts)) {
                const text = str(part?.text);
                if (text) {
                    add("TEXT", text);
                }
                const inline = part?.inlineData || part?.inline_data || part?.video;
                const data = str(inline?.data);
                if (data) {
                    const mimeType = str(inline.mimeType) || str(inline.mime_type);
                    const baseMime = mimeType.split(";", 1)[0].trim().toLowerCase();
                    const isVideo = baseMime.startsWith("video/") || baseMime.startsWith("image/");
                    add(isVideo ? "VIDEO" : "AUDIO", data, { mimeType });
                }
            }
            const outputTranscription = field(content, "outputTranscription", "output_transcription");
            if (outputTranscription) {
                add("OUTPUT_TRANSCRIPTION", str(outputTranscription.text), {
                    finished: !!outputTranscription.finished,
                });
            }
            // What the model found with Google Search.
            const grounding = field(content, "groundingMetadata", "grounding_metadata");
            const pages = list(field(grounding, "groundingChunks", "grounding_chunks"))
                .map((chunk) => ({ title: str(chunk?.web?.title), uri: str(chunk?.web?.uri) }))
                .filter(({ uri }) => /^https?:/i.test(uri)); // They become links.
            const queries = list(field(grounding, "webSearchQueries", "web_search_queries")).filter(str);
            if (pages.length || queries.length) {
                add("SOURCES", { pages, queries });
            }
            if (content.interrupted) {
                add("INTERRUPT");
            }
            if (field(content, "turnComplete", "turn_complete")) {
                add("END_OF_TURN", "", {
                    reason: str(field(content, "turnCompleteReason", "turn_complete_reason")),
                });
            }
        }

        const resumption = field(raw, "sessionResumptionUpdate", "session_resumption_update");
        const newHandle = str(field(resumption, "newHandle", "new_handle"));
        if (newHandle) {
            add("RESUMPTION", newHandle);
        }

        const goAway = field(raw, "goAway", "go_away");
        if (goAway) {
            add("GO_AWAY", str(field(goAway, "timeLeft", "time_left")));
        }

        const usage = field(raw, "usageMetadata", "usage_metadata");
        if (usage) {
            add("USAGE", usage);
        }
        return events;
    }
}

// How long to wait for the WebSocket to open and the setup message to be built,
// and then for setupComplete, not counting the setup message's upload.
const SETUP_TIMEOUT_MS = 30000;
// How long to wait for the backend to answer a session POST (connect, function
// declarations), so a server that accepts the connection and never answers
// (a wedged process, a dead pooled connection) can't leave "Connecting" forever.
const CONTROL_TIMEOUT_MS = 15000;

// Tries for a "connect" while the server can't be reached, waiting 1, 2, then
// 3 s between them: about 6 s for a Connect, where the user is waiting to see
// if it works, and 30 s for a resume, which has a conversation to save.
const CONNECT_ATTEMPTS = 4;
const RESUME_ATTEMPTS = 12;
const MAX_RETRY_DELAY_MS = 3000;
// How long each try of a "connect" waits for an answer. When a link dies
// silently, the browser's idle HTTP connections (up to 6 per host) die with it,
// and each one it reuses costs a try. So a try starts every TRY_INTERVAL_MS
// without waiting for the earlier ones, most of them short, to keep at most 5
// open at once. Both lists end after 30 s. A Connect also gives a slow server
// (e.g. one that is just starting) CONTROL_TIMEOUT_MS, twice.
const TRY_INTERVAL_MS = 1000;
const SHORT_TRY_MS = 4000;
const CONNECT_TRIES_MS = [CONTROL_TIMEOUT_MS, ...Array(14).fill(SHORT_TRY_MS), CONTROL_TIMEOUT_MS];
const RESUME_TRIES_MS = Array(27).fill(SHORT_TRY_MS);
// Function declarations can be 512 KB, and a setup message with a voice sample
// and an avatar image 4 MB, so their time limits allow for an upload at
// 250 kbit/s, less than the microphone needs.
const SLOW_UPLOAD_BYTES_PER_MS = 250 / 8;
// How long after its start a resume tries again, every TRY_INTERVAL_MS, when
// the backend can't reach the Live API or the connection drops again.
const RESUME_RETRY_MS = 30000;

// The longest delay setTimeout supports (a signed 32-bit millisecond count).
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
// The backend lost its connection to the Live API, or couldn't open one because
// of the network. The backend's own code, from the range for applications.
const LIVE_API_LOST_CODE = 4014;
// Close codes for a lost connection rather than an error: the server is going
// away (e.g. the backend restarts for a deploy), the connection to the backend
// dropped (a crash, a network change), and the backend's to the Live API did.
const LOST_CONNECTION_CODES = [1001, 1006, LIVE_API_LOST_CODE];
// Most automatic resumes (GoAway, or a lost connection) allowed per minute.
const AUTO_RESUME_LIMIT = 3;
// The backend sends something at least once per heartbeat interval. After this
// many intervals with nothing, the connection is dead, though no close arrived.
const MAX_QUIET_HEARTBEATS = 3;
// The same for a resume that isn't set up yet, which can still try again on a
// new connection. Not a shorter SETUP_TIMEOUT_MS: a large upload needs that long.
const RESUME_QUIET_HEARTBEATS = 1.5;
// The only model documented to take a context_update during a session.
const CONTEXT_UPDATE_MODEL = "gemini-3.8-live";
// Has no avatar. The only model documented to take enable_affective_dialog.
const NATIVE_AUDIO_MODEL = "gemini-live-2.5-flash-native-audio";
// Characters of a camera or screen frame sent at once; see sendImageMessage().
const FRAME_PART_CHARS = 8192;
const MAX_FRAME_PARTS_IN_FLIGHT = 32;
// More parts go out at once while they wait less than this for each other.
// The user's speech waits behind them as long.
const MAX_FRAME_QUEUE_MS = 100;
// Only translates: audio in, audio out, all the time rather than in turns.
const TRANSLATION_MODEL = "gemini-4-live-translate";
// Server events that mean a conversation is going on, for the idle timeout.
// Audio, avatar video and usage reports also arrive while nobody is there.
const ACTIVITY_EVENTS = new Set([
    "INPUT_TRANSCRIPTION",
    "OUTPUT_TRANSCRIPTION",
    "TEXT",
    "GENERATION_STARTED",
    "END_OF_TURN",
    "INTERRUPT",
    "FUNCTION_CALL",
]);
// Voice activity values that mean the user is speaking, for the idle timeout
// (even with input transcription off). Unknown values are ignored by the UI too.
const VOICE_ACTIVITY_EVENTS = new Set(["ACTIVITY_START", "ACTIVITY_END"]);

/**
 * Formats a duration for messages, e.g. "15 minutes" or "90 seconds".
 * @param {number} ms
 * @returns {string}
 */
function describeDuration(ms) {
    const seconds = Math.round(ms / 1000);
    const [count, unit] = seconds > 0 && seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
    return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * A random v4 UUID. `crypto.randomUUID` exists only in secure contexts (HTTPS
 * or localhost); over plain http from another machine the page builds one from
 * `crypto.getRandomValues`, which every context has.
 * @returns {string}
 */
function randomId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // Version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * What to tell the user about a caught error. Some browser errors have only a
 * name (e.g. Chrome's OverconstrainedError), and older Safari versions reject
 * decodeAudioData() with null.
 * @param {*} error
 * @returns {string}
 */
function errorReason(error) {
    return error?.message || error?.name || "unknown error";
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
        this.endPoint = null;
        this.environment = "prod";

        // Session and Context State
        this.sessionId = randomId();
        this.projectId = null;
        this.model = null;
        this.location = null;

        // Features & Configuration
        this.responseModalities = ["VIDEO"];
        // The user reads the answers: their sound isn't played.
        this.textAnswers = false;
        this.systemInstructions = "";
        this.enableInputTranscript = false;
        this.enableOutputTranscript = false;
        this.enableSessionResumption = false;
        this.resumptionHandle = "";
        this.enableContextCompression = false;
        this.enableProactiveVideo = false;
        this.enableAffectiveDialog = false;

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
        this.endPauseMs = 0;

        // S2ST (Speech to Speech Translation) Settings
        this.enableS2ST = false;
        this.s2stTargetLanguage = "";
        this.echoTargetLanguage = false;

        // Function Calling / Tools Settings
        this.functionCallDefinition = /** @type {Object[] | null} */ (null);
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
            console.log("Default message received callback", message);
        };
        this.onConnectionStarted = () => {
            console.log("Default onConnectionStarted");
        };
        this.onErrorMessage = (message) => {
            alert(message);
        };

        // Internal State
        this.webSocket = null;
        // Handles webSocket's connection as lost, though it hasn't closed.
        /** @type {(reason: string) => void} */
        this.loseConnection = () => {};
        // Resumes the session soon if webSocket's connection no longer works.
        this.checkConnection = () => {};
        this.transportMode = "webrtc";
        this.webRtcManager = new G3RtcWebRtcManager();
        this.webRtcManager.onConnectionFailed = (hadConnected) => {
            if (hadConnected) {
                // The network changed or went away, which ICE notices before
                // the WebSocket's heartbeats do.
                this.loseConnection("the WebRTC connection failed");
                return;
            }
            // E.g. UDP is blocked. The server settled on WebRTC when it set this
            // session up, so WebSocket media needs a new connection.
            const handle = this.latestResumptionHandle || this.resumptionHandle;
            this.fallBackToWebSocketMedia(this.enableSessionResumption ? handle : "");
        };

        // Real-time bandwidth usage statistics
        this.intervalMs = 2000; // Update interval in milliseconds (2 seconds)
        this.bytesIn = 0; // Total bytes received (download)
        this.bytesOut = 0; // Total bytes sent (upload)
        this.intervalId = null; // Timer ID for interval updates
        this.history = []; // Array to store bandwidth history for display
        this.googleSearchEnabled = false; // Enable/disable Google Search tool
        this.isSetupComplete = false; // Whether the server confirmed the setup message
        this.latestResumptionHandle = ""; // Last handle the server sent this session
        this.lostSessionId = ""; // Session whose connection dropped or was replaced, until the backend is told
        this.connectAttempt = 0; // Bumped to cancel a connect in progress
        this.prepareController = /** @type {AbortController | null} */ (null);
        this.cancelResumeClose = /** @type {(() => void) | null} */ (null);
        this.autoResumeTimes = []; // When automatic resumes happened
        this.retryResumeUntil = 0; // performance.now() when the current resume gives up
        this.setupTimer = null;
        // How often the server sends a heartbeat; 0 means it doesn't.
        this.heartbeatMs = 0;
        // Whether the server takes a video frame in parts and says how much of
        // it arrived, and the frame on its way; see sendImageMessage().
        this.takesFrameParts = false;
        /** @type {{text: string, sent: number, parts: {end: number, sentAt: number}[]} | null} */
        this.frameInFlight = null;
        this.framePartLimit = 2; // Parts in flight at once.
        this.fastestPartMs = Infinity; // Of the frame in flight.
        // The files in the setup message on its way, until onSlowUpload() names them.
        /** @type {string[]} */
        this.filesInSetup = [];
        // From the server's --idle_timeout_s; 0 means sessions never time out.
        this.idleTimeoutMs = 0;
        this.lastActivityAt = 0; // performance.now() of the last noteActivity()
        this.idleTimer = null;
        // Called when a session times out for lack of activity; the handler
        // ends the session, as for onErrorMessage.
        this.onIdleTimeout = (message) => this.onErrorMessage(message);
        // Called with the close code when the connection is lost (one of
        // LOST_CONNECTION_CODES) and the session can be resumed.
        /** @type {(closeCode: number) => void} */
        this.onReconnectNeeded = () => {};
        // Called after falling back from WebRTC to WebSocket media. If that needs
        // a new connection, with the handle to resume() from ("" if none).
        /** @type {(reconnectFrom?: string) => void} */
        this.onTransportFallback = () => {};
        // Called once per connection if a heartbeat says that the server is still
        // waiting for a setup message with files.
        /** @type {(files: string[]) => void} */
        this.onSlowUpload = () => {};
        /** Called when the server has all of a camera or screen frame, so the next can go. */
        this.onFrameReceived = () => {};
        console.log("Created Gemini Live API object: ", this);
    }

    /**
     * Sets the location/region and updates the corresponding API host endpoint.
     * @param {string} location - Google Cloud location (e.g., 'us-central1').
     */
    setLocation(location) {
        this.location = location;
        this.setApiHost(this.environment);
    }

    /**
     * Sets the target Google Cloud Project ID.
     * @param {string} projectId - Google Cloud Project ID.
     */
    setProjectId(projectId) {
        this.projectId = projectId;
    }

    /**
     * Sets the Gemini Live model name.
     * @param {string} model - Gemini Live model ID.
     */
    setModel(model) {
        this.model = model;
    }

    /**
     * Sets the transport mode ('webrtc' or 'websocket').
     * @param {string} mode - Transport mode ('webrtc' or 'websocket').
     */
    setTransportMode(mode) {
        this.transportMode = mode === "websocket" ? "websocket" : "webrtc";
    }

    /**
     * Configures the API hostname based on the execution environment.
     * @param {string} environment - Target environment ('prod', 'staging', 'autopush', 'autopush-common', 'staging-common').
     */
    setApiHost(environment) {
        this.environment = environment;
        switch (this.environment) {
            case "autopush-common":
            case "staging-common":
            case "autopush-vertex-bidi":
            case "autopush-vertex-us-bidi":
                this.endPoint = this.environment;
                break;
            case "autopush-us-rep":
            case "autopush-aiplatform.us.rep.sandbox.googleapis.com":
                this.endPoint =
                    "autopush-aiplatform.us.rep.sandbox.googleapis.com";
                break;
            case "staging-us-rep":
            case "staging-aiplatform.us.rep.sandbox.googleapis.com":
                this.endPoint =
                    "staging-aiplatform.us.rep.sandbox.googleapis.com";
                break;
            case "prod-us-rep":
            case "aiplatform.us.rep.googleapis.com":
                this.endPoint = "aiplatform.us.rep.googleapis.com";
                break;
            case "autopush":
                this.endPoint = "autopush-aiplatform.sandbox.googleapis.com";
                break;
            case "staging":
                this.endPoint = "staging-aiplatform.sandbox.googleapis.com";
                break;
            case "prod":
            default:
                if (this.environment !== "prod") {
                    console.error(
                        `Unknown environment: ${this.environment}. Using production API host.`
                    );
                }
                this.endPoint = "aiplatform.googleapis.com";
                break;
        }
    }

    /**
     * Enables or disables live transcription of user input and model output.
     * @param {boolean} input - Whether to enable input transcripts.
     * @param {boolean} output - Whether to enable output transcripts.
     */
    setTranscript(input, output) {
        console.log("input transcript: ", input, "output transcript: ", output);
        this.enableInputTranscript = input;
        this.enableOutputTranscript = output;
    }

    /**
     * Sets the preferred TTS voice name and locale.
     * @param {string} name - TTS voice name (e.g., 'Aoede'). Empty for TRANSLATION_MODEL to
     *     speak in the user's own voice.
     * @param {string} locale - Voice language/locale code (e.g., 'en-US').
     */
    setVoice(name, locale) {
        this.voiceName = name;
        this.voiceLocale = locale;
    }

    /**
     * Sets the session's function declarations.
     * @param {Object[] | null} fcDefinition - From toFunctionDeclarations(), each
     *     with a name (the page refuses other files); null for none.
     */
    setFunctionCall(fcDefinition) {
        this.functionCallDefinition = fcDefinition;
    }

    /**
     * Normalizes an uploaded tools file to a list of Gemini function
     * declarations. Accepts that list itself, a single declaration, Gemini
     * tools ({functionDeclarations: [...]} or {function_declarations: [...]}),
     * or OpenAI-style tools ({type: "function", function: {...}}). Tools can
     * be a list, or be under "tools".
     * @param {*} json - The parsed file.
     * @returns {Object[]}
     */
    static toFunctionDeclarations(json) {
        const list = Array.isArray(json) ? json : Array.isArray(json?.tools) ? json.tools : [json];
        return list.flatMap((entry) => {
            const declarations = entry?.functionDeclarations ?? entry?.function_declarations;
            if (Array.isArray(declarations)) return declarations;
            return entry?.type === "function" && entry.function ? entry.function : [entry];
        });
    }

    /**
     * Sets a custom voice sample audio payload for replicated voice synthesis.
     * @param {string} base64Wav - Base64 encoded WAV audio sample.
     */
    setCustomVoice(base64Wav) {
        this.customVoiceSample = base64Wav;
    }

    /**
     * Configures session resumption parameters.
     * @param {boolean} enable - Whether session resumption is enabled.
     * @param {string} handle - Resumption handle string from a prior session.
     */
    setResumption(enable, handle) {
        this.enableSessionResumption = enable;
        this.resumptionHandle = handle;
    }

    /**
     * Enables or disables context window compression. With it, the server drops
     * the oldest turns when the context window fills up, instead of ending the
     * session.
     * @param {boolean} enable - Whether to enable context window compression.
     */
    setContextCompression(enable) {
        this.enableContextCompression = enable;
    }

    /**
     * Configures audio and video bitrates for the connection. The setup
     * fields are integers, so a typed value is rounded; anything that isn't a
     * positive finite number becomes 0 (not sent).
     * @param {number | string} audioBitrate - Audio bitrate in bits per second.
     * @param {number | string} videoBitrate - Video bitrate in bits per second.
     */
    setBitrates(audioBitrate, videoBitrate) {
        /** @param {number | string} value */
        const toBps = (value) => {
            const bps = Math.round(Number(value));
            return Number.isFinite(bps) && bps > 0 ? bps : 0;
        };
        this.audioBitrate = toBps(audioBitrate);
        this.videoBitrate = toBps(videoBitrate);
    }

    /**
     * Sets Voice Activity Detection (VAD) configuration options.
     * @param {boolean} disableInterruption - Whether to disable interruption handling.
     * @param {boolean} disableDetection - Whether to completely disable VAD.
     * @param {string} startSen - Speech start sensitivity ('low', 'high', or empty).
     * @param {string} endSen - Speech end sensitivity ('low', 'high', or empty).
     * @param {number} [endPauseMs] - How long a pause ends the user's turn; 0 for the server's default.
     */
    setVad(disableInterruption, disableDetection, startSen, endSen, endPauseMs = 0) {
        this.disableInterruption = disableInterruption;
        this.disableDetection = disableDetection;
        this.startSensitivity = startSen;
        this.endSensitivity = endSen;
        this.endPauseMs = endPauseMs;
    }

    /**
     * Enables or disables proactive video: the model may speak about a camera
     * or screen frame without being asked.
     * @param {boolean} enable - Whether to enable proactive video.
     */
    setProactiveVideo(enable) {
        this.enableProactiveVideo = enable;
    }

    /**
     * Enables or disables affective dialog: the model responds to the user's
     * tone of voice. Only sent to NATIVE_AUDIO_MODEL.
     * @param {boolean} enable - Whether to enable affective dialog.
     */
    setAffectiveDialog(enable) {
        this.enableAffectiveDialog = enable;
    }

    /**
     * Configures Speech-to-Speech Translation (S2ST).
     * @param {boolean} enable - Whether S2ST is enabled.
     * @param {string} language - Target translation language code.
     * @param {boolean} [echo] - Whether to repeat speech already in that language rather than
     *     stay silent. Only sent to TRANSLATION_MODEL.
     */
    setS2ST(enable, language, echo = false) {
        console.log(`Setting S2ST to: ${enable}, Target Language: ${language}`);
        this.enableS2ST = enable;
        this.s2stTargetLanguage = language;
        this.echoTargetLanguage = echo;
    }

    /**
     * Sets customized avatar image and MIME type.
     * @param {string} imageData - Base64 encoded image data.
     * @param {string} [mimeType="image/png"] - Image MIME type.
     */
    setCustomizedAvatar(imageData, mimeType = "image/png") {
        this.customizedAvatarData = imageData;
        this.customizedAvatarMimeType = mimeType;
    }

    /**
     * Performs all asynchronous HTTP and media initialization steps required before
     * establishing the WebSocket connection.
     * @param {number} [attempt]
     * @param {boolean} [resuming] - Whether this continues a session that was connected.
     * @returns {Promise<boolean>} Whether the session is ready for its
     *     WebSocket; false if disconnect() abandoned the attempt meanwhile.
     */
    async prepare(attempt = this.connectAttempt, resuming = false) {
        // An attempt that disconnect() abandoned must neither report errors
        // (which would end the next attempt's session) nor touch its state.
        const isCurrent = () => attempt === this.connectAttempt;
        const controller = new AbortController();
        if (isCurrent()) {
            this.prepareController?.abort();
            this.prepareController = controller;
        } else {
            controller.abort();
        }
        const { signal } = controller;
        const sessionId = this.sessionId;
        let created = false;
        try {
            console.log("prepare(): Initializing backend service...");
            const control = await this.initBackendService(sessionId, isCurrent, signal, resuming);
            created = true;
            this.lostSessionId = "";
            if (!isCurrent()) {
                this.abandonSession(sessionId);
                return false;
            }
            if (control?.project_id) {
                this.setProjectId(control.project_id);
            }
            this.idleTimeoutMs = Math.max(0, Number(control?.idle_timeout_s) || 0) * 1000;
            this.heartbeatMs = Math.min(Math.max(0, Number(control?.heartbeat_s) || 0) * 1000, MAX_TIMEOUT_MS);
            this.takesFrameParts = control?.frame_parts === true;

            console.log("prepare(): Setting up function declarations...");
            await this.setupFuncDeclarationToService(sessionId, signal, resuming ? RESUME_ATTEMPTS : CONNECT_ATTEMPTS);
        } catch (error) {
            if (created) {
                this.abandonSession(sessionId);
            }
            if (!isCurrent()) {
                return false;
            }
            this._teardownSession({ abandonConnecting: false });
            this.onErrorMessage(errorReason(error));
            throw error;
        } finally {
            if (this.prepareController === controller) {
                this.prepareController = null;
            }
        }
        if (!isCurrent()) {
            this.abandonSession(sessionId);
            return false;
        }
        return true;
    }

    /**
     * Tells the backend that a session it set up will never open its
     * WebSocket, so the session doesn't count against the server's session
     * limit until it expires.
     * @param {string} sessionId
     */
    abandonSession(sessionId) {
        this.sendPostRequest(
            this.controlUrl,
            { command: "disconnect", session_id: sessionId },
            { timeoutMs: CONTROL_TIMEOUT_MS }
        )
            .catch((error) => console.warn(`Could not release session ${sessionId}:`, error));
    }

    /** Aborts any in-flight prepare() POST or retry backoff. */
    cancelPrepare() {
        this.prepareController?.abort();
        this.prepareController = null;
        this.cancelResumeClose?.();
        this.cancelResumeClose = null;
    }

    /**
     * Tears down local session resources (timers, bandwidth meter, WebRTC, and
     * WebSocket).
     * @param {{abandonConnecting?: boolean, closeWebRtc?: boolean, markClosed?: boolean}} [options]
     */
    _teardownSession({
        abandonConnecting = true,
        closeWebRtc = true,
        markClosed = this.transportMode === "webrtc",
    } = {}) {
        this.clearSetupTimer();
        this.stopUpdateBandwidthUsage();
        this.clearIdleTimer();
        if (closeWebRtc) {
            this.webRtcManager.close({ markClosed });
        }
        const webSocket = this.webSocket;
        this.webSocket = null;
        this.isSetupComplete = false;
        if (webSocket) {
            webSocket.onopen = null;
            webSocket.onclose = null;
            webSocket.onerror = null;
            webSocket.onmessage = null;
            // Also reached from the setup timeout. A handshake that never
            // finished may never have reached the server, whose record would
            // then hold a --max_sessions slot until it expires. (this.webSocket
            // always belongs to this.sessionId; resume() clears it first.)
            if (abandonConnecting && webSocket.readyState === WebSocket.CONNECTING) {
                this.abandonSession(this.sessionId);
            }
            webSocket.close(1000);
        }
    }

    /**
     * Initiates the overall connection process: prepares the session and establishes the WebSocket.
     */
    async connect() {
        // Tear down any previous session first so direct callers that invoke
        // connect() without disconnect() cannot orphan a socket or timers.
        // The page already shows "negotiating" for this attempt; keep it.
        this.cancelPrepare();
        this._teardownSession({ markClosed: false });
        // A fresh ID per connection, so cleanup of the previous connection on
        // the backend can't remove this one.
        this.sessionId = randomId();
        this.latestResumptionHandle = "";
        const attempt = ++this.connectAttempt;
        this.autoResumeTimes = [];
        this.retryResumeUntil = 0;
        try {
            if (!(await this.prepare(attempt))) return; // Cancelled by disconnect().
            console.log("connect(): Preparation successful. Starting WebSocket connection...");
            this.setupWebSocketToService();
            this.startIdleTimer();
        } catch (error) {
            console.error("connect(): Connection sequence failed.", error);
        }
    }

    /**
     * Whether the current session can go on over a new connection: resumption
     * is on and the server has sent this session a handle. A translation needs
     * neither, as a new session translates the next sentence just as well.
     * @returns {boolean}
     */
    canResume() {
        return this.model === TRANSLATION_MODEL || (this.enableSessionResumption && !!this.latestResumptionHandle);
    }

    /**
     * Rate-limits automatic resumes to AUTO_RESUME_LIMIT a minute, so a server
     * that keeps closing connections can't cause a reconnect loop.
     * @returns {boolean} Whether another automatic resume is allowed now.
     */
    takeAutoResume() {
        const now = performance.now();
        this.autoResumeTimes = this.autoResumeTimes.filter((t) => now - t < 60000);
        if (this.autoResumeTimes.length >= AUTO_RESUME_LIMIT) {
            return false;
        }
        this.autoResumeTimes.push(now);
        return true;
    }

    /**
     * Decides what to do about a GoAway. Resuming counts against the same
     * limit as resumes after a lost connection, so a server that sends GoAway
     * right after every setup can't cause a reconnect loop.
     * @returns {"resume"|"unavailable"|"limited"} "resume" if the caller
     *     should resume now, "unavailable" if the session has no handle or
     *     resumption is off, "limited" if too many resumes happened recently.
     */
    goAwayAction() {
        if (!this.canResume()) return "unavailable";
        return this.takeAutoResume() ? "resume" : "limited";
    }

    /**
     * Replaces the current connection with one that resumes the session from
     * `handle`, e.g. after a GoAway. The old connection is closed quietly.
     * @param {string} handle - Session resumption handle; "" starts the
     *     conversation over.
     * @param {number} [retryUntil] - performance.now() until which to try again
     *     if the connection is lost before the session is set up.
     * @returns {Promise<void>} Rejects if the new session could not be prepared.
     */
    async resume(handle, retryUntil = performance.now() + RESUME_RETRY_MS) {
        this.retryResumeUntil = retryUntil;
        const oldSessionId = this.sessionId;
        const oldWebSocket = this.webSocket;
        this.webSocket = null;
        this.isSetupComplete = false;
        this.clearSetupTimer();
        this.stopUpdateBandwidthUsage();
        // Drop the old peer connection now (while keeping local mic/camera
        // for renegotiation) so its stats polling and ICE failure can't
        // overwrite metrics or abort the resume while prepare() runs.
        this.webRtcManager.close({
            keepLocalMedia: true,
            markClosed: this.transportMode === "webrtc",
        });
        this.setResumption(this.enableSessionResumption || !!handle, handle);
        // A new session ID keeps the backend from mixing up the two connections.
        const sessionId = randomId();
        this.sessionId = sessionId;
        this.cancelPrepare();
        const attempt = ++this.connectAttempt;
        if (oldWebSocket && oldWebSocket.readyState === WebSocket.CONNECTING) {
            // Like _teardownSession(): a handshake that never finished may not
            // have reached the backend, so release its pending record now.
            this.abandonSession(oldSessionId);
        } else if (oldWebSocket) {
            // The connect below can reach the backend before this socket's
            // close does, and would get 503 at --max_sessions.
            this.lostSessionId = oldSessionId;
        }
        let finishClose = () => {};
        let closeSettled = !oldWebSocket;
        const closed = oldWebSocket
            ? /** @type {Promise<void>} */ (new Promise((resolve) => {
                finishClose = resolve;
                const done = () => {
                    closeSettled = true;
                    if (this.cancelResumeClose === finishClose) {
                        this.cancelResumeClose = null;
                    }
                    resolve();
                };
                oldWebSocket.onopen = null;
                oldWebSocket.onmessage = null;
                oldWebSocket.onclose = done;
                oldWebSocket.onerror = done;
                if (oldWebSocket.readyState === WebSocket.CLOSED) {
                    done();
                } else {
                    oldWebSocket.close(1000);
                }
            }))
            : Promise.resolve();
        if (!closeSettled) {
            this.cancelResumeClose = finishClose;
        }
        // Close the old connection while the backend prepares the new session.
        // If disconnect() or a new connect/resume runs while the old socket is
        // still closing, cancelPrepare() wakes `closed` so `abandonSession` runs
        // immediately rather than waiting on a stalled close handshake.
        let ready;
        try {
            [, ready] = await Promise.all([closed, this.prepare(attempt, true)]);
        } finally {
            if (this.cancelResumeClose === finishClose) {
                this.cancelResumeClose = null;
            }
        }
        if (!ready) return; // Cancelled by disconnect().
        if (attempt !== this.connectAttempt) {
            // Cancelled while the old connection was still closing.
            this.abandonSession(sessionId);
            return;
        }
        this.setupWebSocketToService();
        // The same conversation goes on, so its last activity still counts;
        // re-arm because the server's idle_timeout_s may have changed.
        this.startIdleTimer({ keepActivity: true });
    }

    /** Tries the current resume again in a moment, unless something ends it first. */
    retryResume() {
        const attempt = this.connectAttempt;
        setTimeout(() => {
            if (attempt !== this.connectAttempt) return;
            this.resume(this.resumptionHandle, this.retryResumeUntil).catch((error) => {
                // resume() already reported the error and ended the session.
                console.error("Session resumption failed: ", error);
            });
        }, TRY_INTERVAL_MS);
    }

    /**
     * Creates the backend's record for a session.
     * @param {string} [sessionId]
     * @param {() => boolean} [isCurrent] - Stops retrying once false.
     * @param {AbortSignal} [signal] - Aborts an in-flight request or backoff.
     * @param {boolean} [resuming] - Keeps trying for longer, and words the error for a resume.
     * @returns {Promise<Object>} The server's reply: project_id, idle_timeout_s, heartbeat_s,
     *     frame_parts.
     */
    async initBackendService(
        sessionId = this.sessionId,
        isCurrent = () => true,
        signal = undefined,
        resuming = false
    ) {
        if (this.model === "gemini-3.5-live-early-exp") {
            this.location = "us-central1";
            if (
                this.environment === "staging-us-rep" ||
                this.environment === "staging-common"
            ) {
                this.setApiHost("staging");
            } else if (
                this.environment === "autopush-us-rep" ||
                this.environment === "autopush-common" ||
                this.environment === "autopush-vertex-bidi" ||
                this.environment === "autopush-vertex-us-bidi"
            ) {
                this.setApiHost("autopush");
            } else if (this.environment === "prod-us-rep") {
                this.setApiHost("prod");
            }
        }
        const postRequestBody = {
            command: "connect",
            session_id: sessionId,
            endpoint: this.endPoint,
            location: this.location,
            // The backend may not have noticed yet that this connection is gone.
            ...(this.lostSessionId ? { replaces: this.lostSessionId } : {}),
        };
        try {
            return await this.postWithRetry(this.controlUrl, postRequestBody, {
                attempts: resuming ? RESUME_ATTEMPTS : CONNECT_ATTEMPTS,
                triesMs: resuming ? RESUME_TRIES_MS : CONNECT_TRIES_MS,
                isCurrent,
                signal,
            });
        } catch (error) {
            if (!error.cancelled) {
                console.error("Error in initBackendService:", error);
            }
            if (error.timeouts > 0 || error.abortedInFlight) {
                // The server may still create the record for an attempt we
                // gave up on, even if a later one failed another way.
                this.abandonSession(sessionId);
            }
            const action = resuming ? "resume" : "start";
            throw new Error(`Could not ${action} the session: ${errorReason(error)}`, { cause: error });
        }
    }

    /**
     * Posts tool / function declarations to the function registry service.
     * @param {string} [sessionId]
     * @param {AbortSignal} [signal] - Aborts the in-flight request.
     * @param {number} [attempts] - As for postWithRetry(). With 1, the request
     *     is sent only once, whether or not it is answered.
     * @returns {Promise<void>}
     */
    async setupFuncDeclarationToService(sessionId = this.sessionId, signal = undefined, attempts = 1) {
        // TRANSLATION_MODEL has no tools, so a failed upload mustn't stop it.
        if (!this.functionCallDefinition || this.model === TRANSLATION_MODEL) {
            return;
        }
        const funcDeclarationMessage = {
            objective: "fc_definition",
            session_id: sessionId,
            functionDefinition: this.functionCallDefinition,
        };
        // Like CONNECT_TRIES_MS, but a large upload needs longer tries, and
        // further apart: they share the uplink.
        const uploadMs = JSON.stringify(funcDeclarationMessage).length / SLOW_UPLOAD_BYTES_PER_MS;
        const intervalMs = TRY_INTERVAL_MS + uploadMs;
        const shortTries = Array(Math.floor(CONTROL_TIMEOUT_MS / intervalMs)).fill(SHORT_TRY_MS + uploadMs);
        const triesMs = attempts > 1 ? [CONTROL_TIMEOUT_MS, ...shortTries, CONTROL_TIMEOUT_MS] : [CONTROL_TIMEOUT_MS];
        try {
            await this.postWithRetry(this.frUrl, funcDeclarationMessage, { attempts, triesMs, intervalMs, signal });
        } catch (error) {
            if (!signal?.aborted) {
                console.error("Error in setupFuncDeclarationToService:", error);
            }
            throw new Error(`Could not set up function declarations: ${errorReason(error)}`, {
                cause: error,
            });
        }
    }

    /**
     * Ends the session if it isn't set up in time.
     * @param {number} [uploadMs] - Extra time for sending the setup message.
     */
    startSetupTimer(uploadMs = 0) {
        this.clearSetupTimer();
        const webSocket = this.webSocket;
        this.setupTimer = setTimeout(() => {
            this.setupTimer = null;
            if (this.webSocket === webSocket && !this.isSetupComplete) {
                this._teardownSession();
                this.onErrorMessage("Timed out waiting for the server to set up the session.");
            }
        }, SETUP_TIMEOUT_MS + uploadMs);
    }

    /** Stops any pending setup timeout. */
    clearSetupTimer() {
        clearTimeout(this.setupTimer);
        this.setupTimer = null;
    }

    /** Stops the idle-inactivity timer, if one is armed. */
    clearIdleTimer() {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
    }

    /**
     * Closes the connection at the user's request. Unlike a close initiated by
     * the server, this doesn't report an error.
     */
    disconnect() {
        this.connectAttempt++; // Abandons a connect() or resume() in progress.
        this.cancelPrepare();
        this._teardownSession();
    }

    /**
     * Records that the user or the conversation did something, which
     * postpones the idle timeout.
     */
    noteActivity() {
        this.lastActivityAt = performance.now();
    }

    /**
     * Ends the session (through onIdleTimeout) once noteActivity() hasn't
     * been called for idleTimeoutMs, so an abandoned tab doesn't hold a
     * server session and its upstream connection indefinitely.
     * @param {{keepActivity?: boolean}} [options] - keepActivity counts from
     *     the last noteActivity() (a resume) instead of from now (a connect).
     */
    startIdleTimer({ keepActivity = false } = {}) {
        this.clearIdleTimer();
        // Even with the timeout off, so a resume that turns it on has a start.
        if (!keepActivity) this.noteActivity();
        if (!this.idleTimeoutMs) return;
        // Browsers run a timeout longer than 2^31-1 ms (~24.8 days) at once,
        // so a longer --idle_timeout_s would make check() spin; it re-arms.
        const wait = (ms) => setTimeout(check, Math.min(Math.max(0, ms), MAX_TIMEOUT_MS));
        const check = () => {
            this.idleTimer = null;
            // A resume's prepare() may have turned the timeout off.
            if (!this.idleTimeoutMs) return;
            const left = this.lastActivityAt + this.idleTimeoutMs - performance.now();
            if (left > 0) {
                this.idleTimer = wait(left);
                return;
            }
            const message = `Disconnected after ${describeDuration(this.idleTimeoutMs)} without activity.`;
            // Tear down before notifying so standalone callers that don't call
            // disconnect() in onIdleTimeout still release the socket, timers,
            // WebRTC peer connection, and any in-flight resume().
            this.disconnect();
            this.onIdleTimeout(message);
        };
        const left = keepActivity ? this.lastActivityAt + this.idleTimeoutMs - performance.now() : this.idleTimeoutMs;
        this.idleTimer = wait(left);
    }

    /**
     * Sends a structured JSON message over the WebSocket connection.
     * @param {Object} message - Message object to serialize and send.
     * @returns {boolean} Whether the message was sent.
     */
    sendMessage(message) {
        if (this.webSocket && this.webSocket.readyState === WebSocket.OPEN) {
            this.webSocket.send(JSON.stringify(message));
            return true;
        }
        console.warn("sendMessage(): WebSocket is not open. Cannot send message:", message);
        return false;
    }

    /**
     * Handler for incoming WebSocket message events.
     * @param {MessageEvent} messageEvent - The WebSocket message event.
     */
    onReceiveMessage(messageEvent) {
        this.bytesIn += this.calculateByteSize(messageEvent.data);

        if (typeof messageEvent.data !== "string") {
            console.warn("Received binary message, ignoring: ", messageEvent.data);
            return;
        }

        let events;
        try {
            const raw = JSON.parse(messageEvent.data);
            if (raw?.frame_received) {
                this.frameInFlight = null;
                this.onFrameReceived();
            }
            if (raw?.frame_progress) this.onFrameProgress(raw.frame_progress);
            if (raw?.heartbeat?.awaiting_setup && this.filesInSetup.length) {
                this.onSlowUpload(this.filesInSetup);
                this.filesInSetup = [];
            }
            events = GeminiLiveResponseMessage.parseAll(raw);
        } catch (error) {
            console.error("Failed to parse incoming WebSocket message as JSON:", error);
            return;
        }
        const webSocket = this.webSocket;
        const connectAttempt = this.connectAttempt;
        const isCurrent = () =>
            this.webSocket === webSocket && this.connectAttempt === connectAttempt;
        for (const message of events) {
            if (!isCurrent()) return;
            if (message.type === "SETUP COMPLETE") {
                this.isSetupComplete = true;
                this.frameInFlight = null;
                this.framePartLimit = 2;
                this.clearSetupTimer();
                if (this.transportMode === "webrtc" && !message.answerSdp) {
                    // Like onConnectionStarted below: a throw here would skip
                    // it and leave the UI "connecting" with the timer cleared.
                    try {
                        this.fallBackToWebSocketMedia();
                    } catch (error) {
                        console.error("Error switching media to the WebSocket:", error);
                        // fallBackToWebSocketMedia() already closed webRtcManager.
                        this._teardownSession({ closeWebRtc: false });
                        this.onErrorMessage(
                            `Could not switch media to the WebSocket: ${errorReason(error)}`
                        );
                        return; // The session has ended; drop the rest.
                    }
                    if (!isCurrent()) return;
                }
            } else if (message.type === "RESUMPTION") {
                this.latestResumptionHandle = message.data;
            } else if (
                ACTIVITY_EVENTS.has(message.type) ||
                (message.type === "VOICE_ACTIVITY" && VOICE_ACTIVITY_EVENTS.has(message.data))
            ) {
                this.noteActivity();
            }
            if (
                message.type === "SETUP COMPLETE" &&
                this.transportMode === "webrtc" &&
                message.answerSdp
            ) {
                console.log(
                    "[WebRTC] Received answerSdp in setupComplete, completing WebRTC session..."
                );
                this.webRtcManager
                    .completeSession(message.answerSdp)
                    .catch((err) => {
                        if (!isCurrent()) return;
                        console.error(
                            "[WebRTC] Failed to complete session with answerSdp:",
                            err
                        );
                        this._teardownSession();
                        this.onErrorMessage(
                            `WebRTC answer negotiation failed: ${errorReason(err)}`
                        );
                    });
            }
            try {
                this.onReceiveResponse(message);
            } catch (error) {
                console.error(`Error handling ${message.type} event:`, error);
            }
            if (!isCurrent()) return;
            if (message.type === "SETUP COMPLETE") {
                // Only now does the server accept input. This runs even if
                // the handler above failed, or the UI would stay "connecting".
                try {
                    this.onConnectionStarted();
                } catch (error) {
                    console.error("Error starting the connection:", error);
                    this._teardownSession();
                    this.onErrorMessage(`Could not start the session: ${errorReason(error)}`);
                    return; // The session has ended; drop the rest.
                }
            }
        }
    }

    /**
     * Switches media to the WebSocket when the server ignored the WebRTC offer
     * (setupComplete without an SDP answer). It then streams audio and video
     * over the WebSocket, which would otherwise be dropped. Also when the peer
     * connection can't connect, which takes a new connection to the server.
     * @param {string} [reconnectFrom] - For onTransportFallback().
     */
    fallBackToWebSocketMedia(reconnectFrom) {
        const cause = reconnectFrom === undefined ? "setupComplete has no SDP answer" : "Could not connect";
        console.warn(`[WebRTC] ${cause}; using WebSocket media.`);
        this.transportMode = "websocket";
        this.webRtcManager.close();
        this.updateBandwidthUsage();
        this.onTransportFallback(reconnectFrom);
    }

    /**
     * Describes why the server closed the connection, for showing to the user.
     * @param {{code: number, reason: string}} event
     * @returns {string}
     */
    static describeClose(event) {
        if (event.code === 1000 && !event.reason) {
            return "The session was closed by the server.";
        }
        if (event.code === 1006) {
            return "Lost the connection to the server.";
        }
        if (event.code === 1009 && !event.reason) {
            // The backend's limit; the voice sample and avatar image count toward it.
            return "Connection closed (code 1009): a message was larger than the server accepts (64 MB).";
        }
        return `Connection closed (code ${event.code})${event.reason ? `: ${event.reason}` : "."}`;
    }

    /**
     * Establishes the WebSocket connection to the proxy service and binds event handlers.
     */
    setupWebSocketToService() {
        console.log("connecting: ", this.proxyUrl);

        const sessionId = this.sessionId;
        const wsUrl = new URL(this.proxyUrl);
        wsUrl.searchParams.append("session_id", sessionId);
        const webSocket = new WebSocket(wsUrl);
        this.webSocket = webSocket;
        let opened = false;
        this.isSetupComplete = false;
        this.filesInSetup = [];
        this.startSetupTimer();

        /** @param {{code: number, reason: string}} event */
        const handleClose = (event) => {
            console.log("websocket closed: ", event.code, event.reason);
            if (this.webSocket !== webSocket) {
                return; // Superseded by disconnect() or resume().
            }
            const wasSetUp = this.isSetupComplete;
            this.webSocket = null;
            this.isSetupComplete = false;
            this.clearSetupTimer();
            this.stopUpdateBandwidthUsage();
            if (!opened) {
                // The handshake failed (e.g. a proxy that drops upgrades), so
                // the server may still hold the record waiting for it.
                this.abandonSession(sessionId);
            }
            if (event.code === 1006) {
                // Also if it never opened: without a network, the request
                // above is lost too.
                this.lostSessionId = sessionId;
            }
            const lost = LOST_CONNECTION_CODES.includes(event.code);
            // A resume that was cut off itself, e.g. by a network that comes and goes.
            const retrying = lost && !wasSetUp && performance.now() < this.retryResumeUntil;
            // Resume the session on a new connection if this one worked and
            // we aren't already resuming in a loop.
            const resumable = retrying || (lost && wasSetUp && this.canResume() && this.takeAutoResume());
            if (!resumable) {
                this.clearIdleTimer();
            }
            this.webRtcManager.close({
                keepLocalMedia: resumable,
                markClosed: this.transportMode === "webrtc",
            });
            if (retrying) {
                this.retryResume();
                return;
            }
            if (resumable) {
                try {
                    this.onReconnectNeeded(event.code);
                } catch (error) {
                    console.error("Error resuming the session:", error);
                    this.clearIdleTimer();
                    this.webRtcManager.close({ markClosed: this.transportMode === "webrtc" });
                    this.onErrorMessage(`Could not resume the session: ${errorReason(error)}`);
                }
                return;
            }
            this.onErrorMessage(GeminiLiveAPI.describeClose(event));
        };
        webSocket.onclose = handleClose;

        // A link that goes away silently (VPN or Wi-Fi loss) gives no close event.
        /** @param {string} reason */
        const lose = (reason) => {
            handleClose({ code: 1006, reason });
            webSocket.close();
        };
        this.loseConnection = lose;
        // Counting ticks rather than elapsed time keeps a page that was
        // suspended from giving up before it reads the messages that waited.
        let quietTicks = 0;
        if (this.heartbeatMs) {
            const watch = setInterval(() => {
                if (this.webSocket !== webSocket) {
                    clearInterval(watch);
                } else if (opened && ++quietTicks >= MAX_QUIET_HEARTBEATS) {
                    clearInterval(watch);
                    lose("no heartbeat from the server");
                }
            }, this.heartbeatMs);
        }
        /** @type {ReturnType<typeof setTimeout>|undefined} */
        let quietTimer;
        /**
         * Has a resume try again if nothing arrives in time before it is set up.
         * @param {number} ms - 0 for no limit.
         */
        const expectAnswer = (ms) => {
            clearTimeout(quietTimer);
            if (!ms || !this.retryResumeUntil || this.isSetupComplete) return;
            quietTimer = setTimeout(() => {
                if (this.webSocket === webSocket && !this.isSetupComplete) lose("no answer to the resume");
            }, Math.min(ms, MAX_TIMEOUT_MS));
        };
        expectAnswer(SHORT_TRY_MS);
        // For when the network is back: with another address the connection is
        // dead, but Chrome doesn't say so, and the watch above takes 20-30 s.
        this.checkConnection = () => {
            if (this.webSocket !== webSocket || !this.isSetupComplete || !this.heartbeatMs || !this.canResume()) return;
            this.sendMessage({ ping: {} }); // Answered with a heartbeat; any message clears the timer.
            clearTimeout(quietTimer);
            quietTimer = setTimeout(() => {
                if (this.webSocket === webSocket) lose("no answer since the network came back");
            }, SHORT_TRY_MS);
        };

        // An error is always followed by a close event, which reports it.
        webSocket.onerror = (event) => {
            console.warn("websocket error: ", event);
        };

        webSocket.onopen = async () => {
            opened = true;
            console.log("websocket open");
            expectAnswer(this.heartbeatMs * RESUME_QUIET_HEARTBEATS);
            try {
                // onConnectionStarted() runs when the server confirms setup.
                await this.sendInitialSetupMessages(webSocket);
            } catch (err) {
                if (this.webSocket !== webSocket) return; // Cancelled meanwhile.
                console.error("Failed during initial setup:", err);
                this._teardownSession();
                this.onErrorMessage(`Setup failed: ${errorReason(err)}`);
            }
        };

        webSocket.onmessage = (event) => {
            if (this.webSocket !== webSocket) return; // Superseded by disconnect() or resume().
            quietTicks = 0;
            this.onReceiveMessage(event);
            expectAnswer(this.heartbeatMs * RESUME_QUIET_HEARTBEATS);
        };

        // Override send to track outbound bandwidth
        const originalSend = webSocket.send.bind(webSocket);
        webSocket.send = (data) => {
            this.bytesOut += this.calculateByteSize(data);
            originalSend(data);
        };

        // Start periodic bandwidth updates for WebSocket mode
        if (this.transportMode !== "webrtc") {
            this.updateBandwidthUsage();
        }
    }

    /**
     * Starts periodic calculation and DOM reporting of upload/download bandwidth usage.
     */
    updateBandwidthUsage() {
        if (this.intervalId) return;

        this.intervalId = setInterval(() => {
            const timeSec = this.intervalMs / 1000;

            // Convert to Kilobytes per second (KB/s)
            const uploadSpeed = (this.bytesOut / 1024) / timeSec;
            const downloadSpeed = (this.bytesIn / 1024) / timeSec;

            const stats = {
                uploadKbps: uploadSpeed,
                downloadKbps: downloadSpeed,
                totalKbps: uploadSpeed + downloadSpeed,
            };

            this.history.push(stats);
            if (this.history.length > 60) this.history.shift(); // Keep last minute of history

            const uploadSpeedElement = document.getElementById("upload-speed");
            const downloadSpeedElement = document.getElementById("download-speed");

            if (uploadSpeedElement) {
                uploadSpeedElement.textContent = uploadSpeed.toFixed(2);
            }
            if (downloadSpeedElement) {
                downloadSpeedElement.textContent = downloadSpeed.toFixed(2);
            }

            // Reset counters for the next interval
            this.bytesIn = 0;
            this.bytesOut = 0;
        }, this.intervalMs);
    }

    /**
     * Stops the periodic bandwidth reporting interval and resets the speed
     * readouts and counters, so an ended connection doesn't leave its last
     * figures on screen or in the next connection's first reading.
     */
    stopUpdateBandwidthUsage() {
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
        }
        this.bytesIn = 0;
        this.bytesOut = 0;
        this.history = [];
        for (const id of ["upload-speed", "download-speed"]) {
            const element = document.getElementById(id);
            if (element) element.textContent = "0.00";
        }
    }

    /**
     * Constructs and sends the initial WebSocket session setup message.
     */
    async sendInitialSetupMessages(webSocket = this.webSocket) {
        console.log("start setting up");

        const isCommonBag =
            this.environment === "autopush-common" ||
            this.environment === "staging-common" ||
            this.environment === "autopush-vertex-bidi" ||
            this.environment === "autopush-vertex-us-bidi";
        let resolvedModel = this.model;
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
                this.environment === "prod-us-rep"
                    ? "gemini-3.8-live"
                    : "gemini-3.1-flash-live-preview-04-2026";
        }
        this.resolvedModel = resolvedModel;
        const modelUri = isCommonBag
            ? `models/${resolvedModel}`
            : `projects/${this.projectId}/locations/${this.location}/publishers/google/models/${resolvedModel}`;

        const sessionSetupMessage = {
            setup: {
                model: modelUri,
                generation_config: this._buildGenerationConfig(),
            },
        };
        const avatarConfig = this._buildAvatarConfig();
        if (avatarConfig) {
            sessionSetupMessage.setup.avatar_config = avatarConfig;
        }

        if (this.enableInputTranscript) {
            sessionSetupMessage.setup.input_audio_transcription = {};
        }
        if (this.enableOutputTranscript) {
            sessionSetupMessage.setup.output_audio_transcription = {};
        }

        if (this.transportMode === "webrtc") {
            const wantsVideo = this.responseModalities.includes("VIDEO");
            console.log(
                `[WebRTC] Generating SDP offer (wantsVideo=${wantsVideo})...`
            );
            const offerSdp = await this.webRtcManager.initiateSession({
                wantsVideo,
                silent: this.textAnswers,
            });
            // ICE gathering takes up to 3 s; the user may have disconnected.
            if (this.webSocket !== webSocket) return;
            sessionSetupMessage.setup.rtc_setup = {
                offer_sdp: offerSdp,
            };
        }

        const sysInstruction = this._buildSystemInstructionConfig();
        if (sysInstruction) {
            sessionSetupMessage.setup.system_instruction = sysInstruction;
        }

        if (this.model !== TRANSLATION_MODEL) {
            Object.assign(sessionSetupMessage.setup, this._buildConversationSetup());
        }

        // Abbreviate base64 payloads (voice sample, avatar image) in the log.
        console.log(
            "setup message: ",
            JSON.stringify(sessionSetupMessage, (key, value) =>
                typeof value === "string" && value.length > 500
                    ? `<${value.length} chars>`
                    : value
            )
        );
        this.sendMessage(sessionSetupMessage);
        if (this.customVoiceSample && this.model !== TRANSLATION_MODEL) this.filesInSetup.push("voice sample");
        if (avatarConfig?.customized_avatar) this.filesInSetup.push("avatar image");
        this.startSetupTimer(JSON.stringify(sessionSetupMessage).length / SLOW_UPLOAD_BYTES_PER_MS);
    }

    /** The setup fields that TRANSLATION_MODEL doesn't take. */
    _buildConversationSetup() {
        const setup = {};
        const toolsConfig = this._buildToolsConfig();
        if (toolsConfig) {
            setup.tools = toolsConfig;
        }

        const sessionResumption = this._buildSessionResumptionConfig();
        if (sessionResumption) {
            setup.session_resumption = sessionResumption;
        }

        if (this.enableContextCompression) {
            // Empty: the server's defaults for when to cut and how much to keep.
            setup.context_window_compression = { sliding_window: {} };
        }

        const realtimeInputConfig = this._buildRealtimeInputConfig();
        if (realtimeInputConfig) {
            setup.realtime_input_config = realtimeInputConfig;
        }

        const proactivityConfig = this._buildProactivityConfig();
        if (proactivityConfig) {
            setup.proactivity = proactivityConfig;
        }

        if (this.enableS2ST) {
            setup.enable_speech_to_speech_translation = true;
        }
        return setup;
    }

    _buildGenerationConfig() {
        if (this.model === TRANSLATION_MODEL) {
            const translationConfig = { target_language_code: this.s2stTargetLanguage };
            if (this.echoTargetLanguage) {
                translationConfig.echo_target_language = true;
            }
            const config = {
                response_modalities: this.responseModalities,
                translation_config: translationConfig,
            };
            // Without a voice, it speaks in the user's own. It refuses a recorded one.
            if (this.voiceName) {
                config.speech_config = {
                    voice_config: { prebuilt_voice_config: { voice_name: this.voiceName } },
                };
            }
            return config;
        }
        const voiceConfig = this.customVoiceSample
            ? {
                replicated_voice_config: {
                    voice_sample_audio: this.customVoiceSample,
                    mime_type: "audio/pcm;rate=24000",
                },
            }
            : {
                prebuilt_voice_config: {
                    voice_name: this.voiceName,
                },
            };

        const languageCode = this.enableS2ST
            ? this.s2stTargetLanguage
            : this.voiceLocale;

        const config = {
            response_modalities: this.responseModalities,
            speech_config: {
                voice_config: voiceConfig,
                language_code: languageCode,
            },
        };
        if (this.enableAffectiveDialog && this.model === NATIVE_AUDIO_MODEL) {
            config.enable_affective_dialog = true;
        }
        return config;
    }

    _buildAvatarConfig() {
        if (!this.responseModalities.includes("VIDEO")) {
            return null;
        }
        const config = {};
        if (this.customizedAvatarData) {
            config.customized_avatar = {
                image_mime_type: this.customizedAvatarMimeType,
                image_data: this.customizedAvatarData,
            };
        } else {
            config.avatar_name = "Piper";
        }
        if (this.audioBitrate > 0) {
            config.audio_bitrate_bps = this.audioBitrate;
        }
        if (this.videoBitrate > 0) {
            config.video_bitrate_bps = this.videoBitrate;
        }
        return config;
    }

    _buildToolsConfig() {
        /** @type {Object[] | null} */
        let fcDef = null;

        if (this.googleSearchEnabled) {
            fcDef = [{ googleSearch: {} }];
        }

        const declarations = this.functionCallDefinition;
        if (declarations) {
            if (!fcDef) {
                fcDef = [];
            }
            // `behavior` belongs to each FunctionDeclaration, not the Tool.
            // Always sent: without it Vertex runs functions as NON_BLOCKING.
            // One in the file wins, so a file can mix both kinds.
            fcDef.push({
                function_declarations: declarations.map((d) => ({ behavior: this.toolBehavior, ...d })),
            });
        }
        return fcDef;
    }

    _buildSystemInstructionConfig() {
        if (!this.systemInstructions.trim()) {
            return null;
        }
        return {
            parts: [{ text: this.systemInstructions }],
        };
    }

    _buildSessionResumptionConfig() {
        if (!this.enableSessionResumption) {
            return null;
        }
        const config = {};
        // A handle pasted into Advanced Settings can carry a trailing newline
        // or space; send only the handle itself.
        const handle = this.resumptionHandle.trim();
        if (handle) {
            config.handle = handle;
        }
        return config;
    }

    _buildRealtimeInputConfig() {
        const hasDetectionConfig =
            this.disableDetection ||
            Boolean(this.startSensitivity) ||
            Boolean(this.endSensitivity) ||
            this.endPauseMs > 0;

        const hasInterruptionConfig = this.disableInterruption;

        if (!hasDetectionConfig && !hasInterruptionConfig) {
            return null;
        }

        const config = {};

        if (this.disableDetection) {
            // Alone: the rest has no effect then, and a server may refuse it.
            config.automatic_activity_detection = { disabled: true };
        } else if (hasDetectionConfig) {
            // Only what the user chose; the rest keeps the server's defaults.
            config.automatic_activity_detection = {};
            if (this.startSensitivity) {
                config.automatic_activity_detection.start_of_speech_sensitivity =
                    `START_SENSITIVITY_${this.startSensitivity.toUpperCase()}`;
            }
            if (this.endSensitivity) {
                config.automatic_activity_detection.end_of_speech_sensitivity =
                    `END_SENSITIVITY_${this.endSensitivity.toUpperCase()}`;
            }
            if (this.endPauseMs > 0) {
                config.automatic_activity_detection.silence_duration_ms = this.endPauseMs;
            }
        }

        if (hasInterruptionConfig) {
            config.activity_handling = "NO_INTERRUPTION";
        }

        return config;
    }

    _buildProactivityConfig() {
        if (!this.enableProactiveVideo) {
            return null;
        }
        // proactive_video requires proactive_audio, with which the model may also stay silent.
        return {
            proactive_audio: true,
            proactive_video: true,
        };
    }

    /**
     * Sends a text interaction message from the user.
     * @param {string} text - User message text.
     * @returns {boolean} Whether it was sent; see sendVoiceActivityMessage().
     */
    sendTextMessage(text) {
        if (!this.isSetupComplete) return false;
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
        this.noteActivity();
        return this.sendMessage(textMessage);
    }

    /** Whether the running session takes a context_update. */
    _takesContextUpdates() {
        // Translation has no context to replace: the server refuses the update.
        return this.isSetupComplete && this.model === CONTEXT_UPDATE_MODEL && !this.enableS2ST;
    }

    /**
     * Replaces the system instructions of the running session, and of its resumes.
     * @param {string} text - The new instructions.
     * @returns {boolean} False if this session can't take them; it keeps the old ones.
     */
    updateSystemInstructions(text) {
        if (!this._takesContextUpdates() || !text.trim()) return false;
        this.systemInstructions = text;
        return this.sendMessage({
            context_update: { system_instruction: this._buildSystemInstructionConfig() },
        });
    }

    /**
     * Replaces the function declarations of the running session, and of its resumes.
     * @param {Object[] | null} fcDefinition - As for setFunctionCall().
     * @returns {boolean} False if this session can't take them; it keeps the old ones.
     */
    updateFunctionCall(fcDefinition) {
        if (!this._takesContextUpdates()) return false;
        this.setFunctionCall(fcDefinition);
        // The simulator also answers without the definitions, only less precisely,
        // so the model doesn't wait for this. A failure is logged there.
        this.setupFuncDeclarationToService().catch(() => {});
        // Replaces the whole list, Google Search included; an empty one clears it.
        return this.sendMessage({
            context_update: { tools: { tools: this._buildToolsConfig() ?? [] } },
        });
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
        if (!this.isSetupComplete) return false;
        const activityMessage = {
            realtime_input: start ? { activity_start: {} } : { activity_end: {} },
        };
        this.noteActivity();
        return this.sendMessage(activityMessage);
    }

    /**
     * Tells the server the microphone stopped (mic off, unplugged, another
     * device picked). With automatic activity detection the server otherwise
     * waits for more audio to decide the user finished speaking, and the last
     * words get no answer. Audio sent later starts a new stream.
     * @returns {boolean} Whether it was sent; see sendVoiceActivityMessage().
     */
    sendAudioStreamEnd() {
        if (!this.isSetupComplete) return false;
        return this.sendMessage({ realtime_input: { audio_stream_end: true } });
    }

    /**
     * Helper to send real-time input media chunks (audio or images).
     * @param {string} data - Base64 encoded media payload.
     * @param {string} mimeType - Media MIME type.
     * @param {boolean} [isVideo=false] - Whether the input should be formatted as a video frame or media chunk.
     * @returns {boolean} Whether it was sent.
     */
    sendRealtimeInputMessage(data, mimeType, isVideo = false) {
        if (!this.isSetupComplete) {
            // The server rejects input before setup completes, e.g. while
            // reconnecting for session resumption. Drop it.
            return false;
        }
        const blob = { mime_type: mimeType, data: data };
        const audio = this.model === TRANSLATION_MODEL ? { audio: blob } : { media_chunks: [blob] };
        const message = { realtime_input: isVideo ? { video: blob } : audio };
        return this.sendMessage(message);
    }

    /**
     * Sends a stream of PCM audio data.
     * @param {string} base64PCM - Base64 encoded 16kHz PCM audio chunk.
     */
    sendAudioMessage(base64PCM) {
        this.sendRealtimeInputMessage(base64PCM, "audio/pcm;rate=16000");
    }

    /**
     * Sends a camera or screen frame, unless the last one is still on its way:
     * on an uplink too slow for them, frames would queue in front of the
     * user's speech and delay it more and more. (bufferedAmount doesn't show
     * this; the operating system's send buffer takes several seconds' worth.)
     * One frame of a shared screen can take seconds too, so it goes out in
     * parts, with the speech in between; the backend puts them together.
     * @param {string} base64Image - Base64 encoded image data.
     * @param {string} [mimeType="image/jpeg"] - Image MIME type.
     */
    sendImageMessage(base64Image, mimeType = "image/jpeg") {
        if (!this.takesFrameParts) {
            this.sendRealtimeInputMessage(base64Image, mimeType, true);
            return;
        }
        if (this.frameInFlight || !this.isSetupComplete) return;
        const video = { mime_type: mimeType, data: base64Image };
        this.frameInFlight = { text: JSON.stringify({ realtime_input: { video } }), sent: 0, parts: [] };
        // Its first part has none to wait for, so it shows how long the round
        // trip takes now: that can grow during a session.
        this.fastestPartMs = Infinity;
        this.sendFrameParts();
    }

    /** Sends as much of the frame in flight as may be on its way at once. */
    sendFrameParts() {
        const frame = this.frameInFlight;
        if (!frame || this.webSocket?.readyState !== WebSocket.OPEN) return;
        while (frame.sent < frame.text.length && frame.parts.length < this.framePartLimit) {
            const end = frame.sent + FRAME_PART_CHARS;
            const kind = end < frame.text.length ? "frame_part:" : "frame_end:";
            this.webSocket.send(kind + frame.text.slice(frame.sent, end));
            frame.parts.push({ end, sentAt: performance.now() });
            frame.sent = end;
        }
    }

    /**
     * Sends more of the frame in flight, and adapts how many parts may be on
     * their way to how long the ones that arrived had to wait.
     * @param {number} chars - How much of the frame the server has.
     */
    onFrameProgress(chars) {
        const parts = this.frameInFlight?.parts ?? [];
        for (const { sentAt } of parts.splice(0, parts.filter(({ end }) => end <= chars).length)) {
            const tookMs = performance.now() - sentAt;
            this.fastestPartMs = Math.min(this.fastestPartMs, tookMs);
            this.framePartLimit =
                tookMs - this.fastestPartMs < MAX_FRAME_QUEUE_MS
                    ? Math.min(this.framePartLimit + 1, MAX_FRAME_PARTS_IN_FLIGHT)
                    : Math.ceil(this.framePartLimit / 2);
        }
        this.sendFrameParts();
    }

    /**
     * Executes an HTTP POST request and parses the JSON response.
     * @param {string} url - Target HTTP URL.
     * @param {Object} data - JSON payload to post.
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options] - `signal`
     *     aborts the request; `timeoutMs` (if > 0) fails it with an Error whose
     *     `timeout` is true when the reply hasn't fully arrived by then.
     * @returns {Promise<Object>} Parsed JSON response; rejects on an HTTP error
     *     or a reply that isn't a JSON object.
     */
    async sendPostRequest(url, data, { signal, timeoutMs = 0 } = {}) {
        if (!(timeoutMs > 0)) {
            return this.fetchJson(url, data, signal);
        }
        // AbortSignal.any() and AbortSignal.timeout() would do this, but
        // any() needs Safari 17.4 and Firefox 124.
        const controller = new AbortController();
        const forwardAbort = () => controller.abort(signal?.reason);
        if (signal?.aborted) {
            forwardAbort();
        } else {
            signal?.addEventListener("abort", forwardAbort, { once: true });
        }
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
        try {
            return await this.fetchJson(url, data, controller.signal);
        } catch (error) {
            if (timedOut) {
                throw Object.assign(new Error(`the server didn't answer within ${timeoutMs / 1000} s`), {
                    timeout: true,
                });
            }
            throw error;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", forwardAbort);
        }
    }

    /**
     * POSTs `data` as JSON and parses the reply (see sendPostRequest()).
     * @param {string} url
     * @param {Object} data
     * @param {AbortSignal} [signal]
     * @returns {Promise<Object>}
     */
    async fetchJson(url, data, signal) {
        const response = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify(data),
            signal,
        });

        /** @type {any} */
        let receivedData = null;
        try {
            receivedData = await response.json();
        } catch (error) {
            if (signal?.aborted) throw error;
            // Not JSON; fall through to the status check.
        }
        if (!response.ok) {
            // The backend's errors are {"error": "<text>"}; a proxy's are usually HTML.
            const detail = typeof receivedData?.error === "string" ? receivedData.error : response.statusText;
            throw Object.assign(
                new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`),
                { status: response.status }
            );
        }
        // The backend answers every POST with a JSON object. Anything else
        // (e.g. a captive portal's HTML page) means the request never reached
        // it, so a "connect" must not be taken as a session the server created.
        if (typeof receivedData !== "object" || receivedData === null || Array.isArray(receivedData)) {
            const type = response.headers.get("Content-Type") || "no content type";
            throw new Error(
                `the server's reply wasn't JSON (HTTP ${response.status}, ${type}); ` +
                    "a proxy or captive portal may be in the way"
            );
        }
        console.log("Received data:", receivedData);
        return receivedData;
    }

    /**
     * Like sendPostRequest(), but starts another try every `intervalMs` until
     * one is answered. The first reply, or failure other than a timeout,
     * settles it and aborts the other tries.
     * @param {string} url
     * @param {Object} data
     * @param {number[]} triesMs - Each try's timeout.
     * @param {number} intervalMs
     * @param {AbortSignal} [signal]
     * @returns {Promise<Object>} Rejects with an error whose `unanswered`
     *     counts the tries the server may still act on.
     */
    async postOverlapping(url, data, triesMs, intervalMs, signal) {
        const controller = new AbortController();
        const forwardAbort = () => controller.abort(signal?.reason);
        signal?.addEventListener("abort", forwardAbort, { once: true });
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        try {
            return await new Promise((resolve, reject) => {
                let started = 0;
                let timeouts = 0;
                const start = () => {
                    const timeoutMs = triesMs[started++];
                    if (started < triesMs.length) timer = setTimeout(start, intervalMs);
                    this.sendPostRequest(url, data, { signal: controller.signal, timeoutMs }).then(resolve, (error) => {
                        if (!error.timeout) {
                            reject(Object.assign(error, { unanswered: started - 1 }));
                        } else if (++timeouts === triesMs.length) {
                            reject(Object.assign(error, { unanswered: timeouts }));
                        }
                    });
                };
                start();
            });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", forwardAbort);
            controller.abort();
        }
    }

    /**
     * Like postOverlapping(), but retries network failures (not HTTP errors),
     * e.g. while the backend restarts, up to `attempts` times in all. The
     * request must be safe to repeat.
     * @param {string} url
     * @param {Object} data
     * @param {{attempts?: number, triesMs?: number[], intervalMs?: number,
     *     isCurrent?: () => boolean, signal?: AbortSignal}} [options] -
     *     `triesMs` and `intervalMs` as for postOverlapping(). `isCurrent` returning false or
     *     `signal` aborting (e.g. after disconnect()) stops the request and
     *     retries; the error then has `cancelled` set, and `abortedInFlight`
     *     if an active request was aborted.
     * @returns {Promise<Object>} Rejects with the last error, whose `timeouts`
     *     counts the tries that got no answer (the server may still act on
     *     those).
     */
    async postWithRetry(
        url,
        data,
        {
            attempts = CONNECT_ATTEMPTS,
            triesMs = CONNECT_TRIES_MS,
            intervalMs = TRY_INTERVAL_MS,
            isCurrent = () => true,
            signal,
        } = {}
    ) {
        let timeouts = 0;
        for (let attempt = 1; ; attempt++) {
            try {
                if (!isCurrent() || signal?.aborted) {
                    throw Object.assign(new Error("cancelled"), { cancelled: true });
                }
                // At least one: the last try can be the one that failed.
                const left = triesMs.slice(Math.min(timeouts, triesMs.length - 1));
                return await this.postOverlapping(url, data, left, intervalMs, signal);
            } catch (error) {
                if (error.cancelled) {
                    throw Object.assign(error, { timeouts });
                }
                // fetch() rejects with a TypeError when the server is
                // unreachable; a proxy in front of it answers 502-504.
                timeouts += error.unanswered ?? 0;
                if (signal?.aborted) {
                    // An in-flight POST was aborted before we saw a network or
                    // HTTP failure: the server may still have created a record.
                    const abortedInFlight = !error.timeout && !error.status && !(error instanceof TypeError);
                    throw Object.assign(new Error("cancelled"), {
                        cancelled: true,
                        abortedInFlight,
                        timeouts,
                    });
                }
                const transient = error instanceof TypeError || [502, 503, 504].includes(error.status);
                if (!transient || attempt >= attempts) {
                    throw Object.assign(error, { timeouts });
                }
                if (!isCurrent()) {
                    throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
                }
                console.warn(`POST ${url} failed (${errorReason(error)}); retrying...`);
                await /** @type {Promise<void>} */ (
                    new Promise((resolve) => {
                        if (signal?.aborted) {
                            resolve();
                            return;
                        }
                        const onAbort = () => {
                            clearTimeout(timer);
                            resolve();
                        };
                        const timer = setTimeout(() => {
                            signal?.removeEventListener("abort", onAbort);
                            resolve();
                        }, Math.min(1000 * attempt, MAX_RETRY_DELAY_MS));
                        signal?.addEventListener("abort", onAbort, { once: true });
                    })
                );
            }
        }
    }

    /**
     * Calculates the approximate byte size of a payload.
     * @param {string|ArrayBuffer|ArrayBufferView|Blob} data - Payload to measure.
     * @returns {number} Payload size in bytes.
     */
    calculateByteSize(data) {
        if (typeof data === "string") {
            return new Blob([data]).size;
        }
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
            return data.byteLength;
        }
        if (data instanceof Blob) {
            return data.size;
        }
        return 0;
    }
}

console.log("loaded gemini-live-api.js");
