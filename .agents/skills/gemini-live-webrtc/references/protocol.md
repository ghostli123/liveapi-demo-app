# Gemini Live API over WebRTC: protocol reference

## Session flow

1. The client creates an `RTCPeerConnection`, adds all of its transceivers,
   creates an offer, and waits for ICE gathering.
2. The client opens the `BidiGenerateContent` WebSocket and sends `setup` with
   `rtc_setup.offer_sdp`.
3. The server replies with `setupComplete`, which carries `sessionId` and
   `rtcSetupComplete.answerSdp`. The client adds a foundation to the answer's
   candidates, which Firefox needs, and applies it with
   `setRemoteDescription()`.
4. Audio and video flow over the peer connection. Everything else flows over
   the WebSocket.
5. The two connections form one session. When either one closes or fails,
   close the other.

## `setup` fields

Only `rtc_setup` is new. All other `setup` fields work as in a WebSocket-media
session.

```json
{
  "setup": {
    "model": "projects/PROJECT_ID/locations/us/publishers/google/models/gemini-3.8-live",
    "generation_config": { "response_modalities": ["AUDIO"] },
    "system_instruction": { "parts": [{ "text": "..." }] },
    "tools": [{ "function_declarations": [] }],
    "input_audio_transcription": {},
    "output_audio_transcription": {},
    "session_resumption": {},
    "rtc_setup": { "offer_sdp": "v=0\r\no=- ..." }
  }
}
```

`response_modalities` takes `AUDIO` or `VIDEO`, not `TEXT`. For text, ask for
`AUDIO` with `output_audio_transcription` and show the transcript.

The response:

```json
{
  "setupComplete": {
    "sessionId": "...",
    "rtcSetupComplete": { "answerSdp": "v=0\r\n..." }
  }
}
```

## Media

| | Client to model | Model to client |
| :---- | :---- | :---- |
| Audio | Opus, 48 kHz, one `sendonly` audio transceiver | Opus, 48 kHz, one `recvonly` audio transceiver |
| Video | VP8 (VP9, AV1 accepted; not H.264), one `sendonly` video transceiver | VP8 avatar video, 704 × 1280, about 24 fps, one `recvonly` video transceiver |

Only add the transceivers you need. A voice-only client needs the two audio
transceivers.

The model's audio and video tracks don't share a media stream ID, so build one
`MediaStream` from both receiver tracks and play it in a single `<video>`
element.

## Avatar video

Set the response modality to video and choose an avatar in `setup`:

```javascript
generation_config: { response_modalities: ["VIDEO"] },
avatar_config: { avatar_name: "Piper" },
```

Add a `recvonly` video transceiver in step 1, before `setLocalDescription()`:

```javascript
const modelVideo = pc.addTransceiver("video", { direction: "recvonly" });
```

When the answer arrives, play voice and video together:

```javascript
// <video id="avatar" autoplay playsinline></video>
avatar.srcObject = new MediaStream(
  [modelAudio.receiver.track, modelVideo.receiver.track]);
await avatar.play();
```

## Camera and screen input

Add a `sendonly` video transceiver in step 1 and keep its sender:

```javascript
const camera = await navigator.mediaDevices.getUserMedia({ video: true });
const cameraSender = pc.addTransceiver(camera.getVideoTracks()[0],
  { direction: "sendonly" }).sender;
```

Switch to screen sharing at any time without renegotiation:

```javascript
const screen = await navigator.mediaDevices.getDisplayMedia({ video: true });
await cameraSender.replaceTrack(screen.getVideoTracks()[0]);
```

When the session ends, stop the screen's track too. After a reconnect, add the
screen's track instead of the camera's if the user is still sharing, and when the
track fires `ended` (the browser's own "Stop sharing" button), go back to the camera
with `replaceTrack()`.

To start with screen sharing and no camera, pass the screen track to
`addTransceiver()` instead.

## Text input and tools

These are unchanged and use the WebSocket:

```javascript
ws.send(JSON.stringify({
  client_content: {
    turns: [{ role: "user", parts: [{ text: "Hello" }] }],
    turn_complete: true,
  },
}));

// On msg.toolCall:
ws.send(JSON.stringify({
  tool_response: {
    function_responses: msg.toolCall.functionCalls.map((call) => ({
      id: call.id, name: call.name,
      response: { status: "ok", retryable: false, result: "..." },
    })),
  },
}));
```

Put `status` and `retryable` in every response, and when there is no result, a
`message` that says why and what to ask the user (`status: "no_results"` or
`"invalid_argument"`, for example). Without them `gemini-3.8-live` may call the
function again and again with other arguments before it answers. Set a limit in
the system instruction too: "If a tool call returns no results, tell the user
instead of trying other parameters. Never make more than two tool calls in a row
without speaking to the user."

A function declared without a `behavior` runs as `NON_BLOCKING`: the
conversation goes on while your code works, and the model uses the result once
it is idle. To change that, add `scheduling: "INTERRUPT"` or `"SILENT"` to the
function response, beside `response`. To make the model wait for the result
instead, put `"behavior": "BLOCKING"` in the function's declaration. If the user
speaks or types while the model waits, the server cancels the call: it sends
`serverContent.interrupted`, then `toolCallCancellation` with the calls' `ids`.
Don't send a response for those, and undo what the function did if you need to.

While a `NON_BLOCKING` function runs, the model sometimes calls it again with the
same arguments and a new `id`. If running it twice would do harm, such as a second
booking, ignore a call that equals one you haven't answered yet. The ignored call
needs no response.

## Changing instructions or tools during a session

`gemini-3.8-live` takes a new system instruction, a new tool list, or both, in a
running session. Send `context_update` on the WebSocket:

```javascript
ws.send(JSON.stringify({
  context_update: {
    system_instruction: { parts: [{ text: "Respond only in Spanish." }] },
    tools: { tools: [{ function_declarations: [{ name: "get_weather" }] }] },
  },
}));
```

- A field you leave out keeps its value.
- `tools` holds an object with its own `tools` list, unlike in `setup`. The list
  replaces the whole old one, so include every tool to keep; `{ tools: [] }`
  removes them all.
- `google_search` works after an update only if `setup` declared it too. Web
  Grounding for Enterprise, Agent Search and RAG Engine can be declared only in
  `setup`; an update with one of them is refused.
- Speech translation sessions refuse the update.
- The next answer can take longer, because an update invalidates the prompt
  cache. Send one only when something changed.
- When you resume, put the current instruction and tools in the new `setup`, not
  the original ones.

## Session resumption

1. Send `session_resumption: {}` in the first `setup` to receive handles.
2. Keep the latest `sessionResumptionUpdate.newHandle` when `resumable` is true.
3. On `goAway` or a disconnect, close the WebSocket and the peer connection.
   `goAway` comes about 60 seconds ahead (see its `timeLeft`), so first let the
   model finish its answer and take the handle that follows it, as
   `reconnectBetweenTurns()` in `examples/avatar-camera-tools.html` does.
4. Create a new peer connection and offer (step 1), open a new WebSocket, and
   send `setup` with `session_resumption: { handle }` and the new `rtc_setup`.

The conversation context carries over. The new session gets a new `sessionId`.
Local microphone and camera tracks can be reused on the new peer connection.

## Migrating from WebSocket media

| Area | Before (WebSocket media) | After (WebRTC) |
| :---- | :---- | :---- |
| Microphone, camera, screen | Base64 chunks in `realtime_input` | Tracks on the peer connection |
| Model voice, avatar video | `inlineData` parts in `serverContent` | Remote tracks played by a media element |
| Interruptions | Clear the playback queue on `interrupted` | Nothing to clear; the server stops sending audio |
| Setup, text, tools, transcripts, turn events | WebSocket | WebSocket (unchanged) |

Remove: microphone capture through `AudioWorklet` or `ScriptProcessor`,
resampling to 16 kHz, base64 encoding, `realtime_input` media messages,
decoding of `inlineData` audio, and the playback queue. Keep: `setup`,
`client_content`, tool handling, transcript display, and turn handling.

## Non-browser clients

Any standards-compliant WebRTC stack works, such as libwebrtc on mobile. The
same rules apply: add all transceivers before the offer, wait for ICE
gathering, send the offer unchanged, add a foundation to the answer's
candidates, and close both connections together. The browser is the validated
client.
