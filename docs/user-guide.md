# User guide

Controls on the page are in bold. Most are in the settings beside the chat (below it in a small window), many of them under **Advanced Settings** at the end. You can also drop a file on the button that uploads it.

- [Start a session](#start-a-session)
- [Talk and type](#talk-and-type)
- [Camera and screen](#camera-and-screen)
- [The model's answers](#the-models-answers)
- [Functions and Google Search](#functions-and-google-search)
- [Translation](#translation)
- [Resuming a conversation](#resuming-a-conversation)
- [Long and idle sessions](#long-and-idle-sessions)
- [What the page keeps](#what-the-page-keeps)
- [Slow connections](#slow-connections)
- [When something goes wrong](#when-something-goes-wrong)

## Start a session

Click **Connect**. By default that is `gemini-3.8-live` over WebRTC, answering with avatar video.

- **Transport**: WebRTC has lower latency, but not every environment supports it; `prod` always uses the WebSocket. If it can't connect within 15 seconds, e.g. because the network blocks UDP, the app goes on over the WebSocket and says so in the chat. Later connections then use the WebSocket until you pick WebRTC again, reload the page, or the computer goes offline and back online. If WebRTC is turned off in the browser, every connection uses the WebSocket.
- **Location**, **Environment** (the endpoint) and **Model**: changing the environment also picks a model it serves, and picking a model that only some endpoints serve, such as `gemini-live-2.5-flash-native-audio`, goes to one of those until you pick another model. Some environments and models need access your project may not have; the app then shows the Live API's reason.

A session keeps the settings it was connected with. If you change one meanwhile, the chat says that it applies from the next connection. These apply sooner:

- **Speaker** and **Show input and avatar side by side**: at once.
- **System Instructions** (when you leave the field) and uploaded function declarations: at once with `gemini-3.8-live`, except while translating. Clearing the instructions waits for the next connection.
- **Audio Interval** and **Video Interval**: the next time you start the microphone, camera or screen share.

During a session the page asks the browser to keep the screen on.

## Talk and type

Text: type in the message box and press Enter. Shift+Enter starts a new line.

Voice: click the microphone button, or press Ctrl+D (⌘D on a Mac).

- A "hearing you" badge (an ear icon in small windows) shows while the server detects your speech.
- Turning the microphone off in the middle of a sentence ends your turn, and the model answers what it heard.
- The chat shows what was heard and said. **Input Audio Transcripts** and **Output Audio Transcripts** turn that off.
- If the system or the browser mutes the microphone, the chat says so in Chrome. Firefox doesn't report the system's mute.

The defaults for taking turns suit most conversations. To change them, set these under **Advanced Settings** before you connect:

| Setting | Effect |
| --- | --- |
| **Pause That Ends Your Turn** | How long you can stop to think before the model answers, 1-2000 ms. Longer pauses also delay its answers. |
| **Start Sensitivity**, **End Sensitivity** | How readily the server decides that you started or stopped speaking. |
| **Disable Interruption** | The model finishes its answer even if you speak over it. |
| **Disable Audio Endpointing Detection** | You mark your turn yourself, with **Start speaking** and **Done speaking** or Ctrl+Shift+D (⇧⌘D). The pause and the sensitivities have no effect then and are disabled. |
| **Enable Affective Dialog** | The model takes your tone of voice into account. Only for `gemini-live-2.5-flash-native-audio`; by the Live API's documentation, results can be unexpected. |

## Camera and screen

The camera button sends your camera, and the screen button shares a screen or window. Only one runs at a time. The screen button is hidden in browsers that can't share, which includes most phones.

- The model gets at most one frame a second.
- If the camera or microphone stops on its own (unplugged, or its permission withdrawn), the app turns its button off and says so.
- Firefox with protection against fingerprinting (`privacy.resistFingerprinting`, on in Tor Browser and LibreWolf) keeps the page from reading pictures, so over the WebSocket the model sees nothing. The chat then says so. Click the picture icon in the address bar and allow the use of canvas image data; the frames start at once.
- **Enable Proactive Video** (before connecting) lets the model comment on what it sees without being asked. It may also ignore speech that isn't meant for it. Every frame can make the model generate, so a session can cost much more, and not every model supports it.

## The model's answers

Under **Model Behavior**, choose whether the model answers with Video (the avatar), Audio, or Text. The Live API always answers in speech: with Text, the page shows the transcript and plays no sound. `gemini-live-2.5-flash-native-audio` has no avatar, so Video gives you audio there.

To hear something again over the WebSocket, go back in the avatar's player, for example with the left arrow key. It keeps at least the last 10 seconds, and then plays a little faster until it has caught up. Video over WebRTC can't go back.

### Voice

**Voice Name** has 30 preset voices. **Speaker** picks where the voice plays. It appears in Chrome and Edge on a computer once you have allowed the microphone; in other browsers, use the system's sound settings.

**Voice Locale** is the language you expect the model to speak. It is a hint: the model may answer in another language if it hears you speak one. To keep it to one, also say so in **System Instructions**, for example "RESPOND IN FRENCH. YOU MUST RESPOND UNMISTAKABLY IN FRENCH." The languages without a region in their code, such as Swedish (sv), are documented only for `gemini-3.8-live`.

### Branded voice

The model speaks in a voice from a sample. The project must be allowlisted for replicated voice; otherwise the session closes with "not allowlisted for replicated voice".

1. Click **Upload audio file**, or **Create a new branded voice** to record one.
    - A sample should be 10 to 20 seconds long. Recording stops by itself at 20.
    - Of a longer file (up to 200 MB), the first 20 seconds after any silence at its start are used.
    - During a session the model doesn't hear the recording, and is muted until it ends.
1. Pick it in the **Voice** menu. It replaces the one under **Voice Name**, which is disabled meanwhile; **None** goes back to that.
1. Connect.

### Custom avatar

Click **Custom avatar image** before connecting, and choose a PNG, JPEG or WebP image of up to 20 MB, or click **Use the sample image**. The Live API asks for at least 704x1280 pixels (or 1280x704); the page scales images over 2 MB down. The project must be allowlisted for custom avatars; otherwise the session closes with "not allowlisted for customized avatar".

### Saving the avatar video

Check **Save avatar video** and use the WebSocket transport. Video over WebRTC can't be saved.

- The MP4 downloads when you disconnect.
- A session that reconnected gives one chat link per part instead. Download them before you connect again or leave the page.
- Saving stops at 512 MB, about 8 to 10 minutes. The video up to that point is still saved.

### Metrics

Hover over, click or tap 📊 for transport, bandwidth, frame rate, packet loss, the last turn's tokens, and response latency. Latency runs from the end of your message or speech, or from the result of a NON_BLOCKING function, to the model's first audio or text.

## Functions and Google Search

Upload a JSON list of function declarations (up to 512 KB) with **Upload .json file**; [`fc_definition.json`](../fc_definition.json) is an example, and OpenAI's tool lists work too. No function really runs: when the model calls one, the backend asks another Gemini model for a plausible result. The chat shows each call and the start of its result.

- **Tool Behavior**: with BLOCKING (the default), the model waits for the result; if you speak or type meanwhile, the Live API cancels the call. With NON_BLOCKING, the conversation goes on meanwhile. If the model then repeats a call that is still running, with the same arguments, the page ignores the second one and the chat says so.
- **Scheduling** (NON_BLOCKING only): what the model does when the result arrives. It mentions it once it is idle (WHEN_IDLE), interrupts itself (INTERRUPT), or only remembers it (SILENT). By the Live API's documentation, `gemini-3.8-live` treats INTERRUPT as WHEN_IDLE while you are speaking.
- A `behavior` in the file's own declaration takes precedence. Not every model supports both: `gemini-3.1-flash-live-preview` always waits.
- The declarations stay for later connections until you click **Remove**.
- If the model keeps calling functions instead of answering, set a limit in **System Instructions**, as the Live API's documentation advises: "If a tool call returns no results, tell the user instead of trying other parameters. Never make more than two tool calls in a row without speaking to the user."

**Enable Google Search** is on by default. After an answer that used it, the chat links to the pages and searches behind the answer.

## Translation

Pick the model `gemini-4-live-translate` and one of its 78 languages under **Target Language**, connect, and turn on the microphone. The model translates while you talk. Use headphones, or the microphone may pick up the translation.

- It speaks in your own voice, or for everyone in the one you pick under **Voice**.
- It is silent while you speak the target language. **Repeat Speech Already in the Target Language** changes that, for when two people share the microphone.
- It needs the `prod` environment, the location `global` and the WebSocket. Picking the model sets these, and picking another puts yours back.
- It uses only **System Instructions** (e.g. a glossary) and the transcripts besides. There is no avatar, branded voice, typed text, camera, screen, function or search.
- So far it was tested only against the mock, not the real model.

**Enable Speech-to-Speech Translation** asks the other models to translate instead, into the **S2ST Target Language**. **Voice Locale** has no effect then and is disabled.

## Resuming a conversation

With **Enable session resumption** (on by default), the app reconnects and the conversation goes on when:

- the Live API closes a connection that has reached its time limit,
- the network drops or changes, or the backend restarts, or
- an established WebRTC connection fails.

It keeps trying for about 30 seconds. The microphone, camera or screen share stays on. Before a time limit, the app waits up to about 50 seconds for the model to finish its answer. If the answer takes longer, or the connection breaks during it, what you said last may be lost, and the chat asks you to repeat it. After three reconnects within a minute the session ends with an error instead.

After an error or a page reload, click **Connect** to continue the conversation; the chat says so.

- To start a new one instead, clear **Resumption Handle** first.
- **Disconnect** ends the conversation. The chat then shows its handle; enter that in **Resumption Handle** before connecting to take it up again. During a session that can resume, the field is read-only and shows the current handle.

## Long and idle sessions

- By the Live API's documentation, a session ends once it fills the model's context window: after about 15 minutes with audio only, and 2 with video. With **Enable context window compression** (off by default, set before connecting), the server drops the oldest turns instead. The model then forgets how the conversation began, but keeps the system instructions.
- A session ends after 15 minutes without conversation, typing or clicks. **Connect** continues it. The server's [`--idle_timeout_s`](server.md#options) changes the limit.

## What the page keeps

| What | Until |
| --- | --- |
| Settings, and the microphone, camera and speaker you picked | You change them, or click **Reset all settings** (not during a session) |
| The conversation's handle and the last 500 lines of the chat | **Disconnect**, clearing the handle, or closing the tab |
| Function declarations, avatar image, selected branded voice | You remove them, or close the tab |

On a shared computer, disconnect and close the tab when you are done.

- To compare settings, open the app in several tabs. Each keeps its own over a reload.
- A tab holds about 5 MB, so a very large image may not fit. The chat then says to choose it again.
- To keep the chat, click the download button beside Send before you close the tab.
- A reload, Back or closing the tab ends the session. The browser asks first, except on iPhone and iPad.

## Slow connections

WebRTC adapts to the connection by itself. Over the WebSocket:

- Avatar video has a fixed bitrate. If your connection can't carry it, answers come later and later; the chat then names a **Video Bitrate** to set before the next connection. The bitrates are for the avatar, so they are disabled when the model answers with Audio or Text.
- Camera and screen frames go out once a second, or less often on a slow uplink, so that they don't delay your speech. **Video Interval** sets the time between them (100-60000 ms, default 1000). Shorter than a second mostly costs upload.
- Microphone audio goes out every 40 ms. **Audio Interval** changes that (20-1000 ms). On an uplink under 300 kbit/s in a noisy place, 200 delays your speech less.

## When something goes wrong

- If the server ends a session, the app shows the close code and the Live API's reason, such as a missing model or a permission error.
- Errors from the backend itself show only their type, since the full text can name internal hosts or files. The server log has the detail.
- If an answer is missing or cut short because it was blocked or a function call was invalid, the chat gives the reason, such as `PROHIBITED_INPUT_CONTENT`.
- If the microphone, camera and sound don't work from another machine, open the page over HTTPS or an SSH tunnel; see [Access from other machines](server.md#access-from-other-machines).
