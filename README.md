# Gemini Live API Demo

A web app for talking to Gemini through the [Gemini Live API](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/multimodal-live) with your voice, camera, or screen. The model can answer with audio, text, or a talking avatar video.

<details>
<summary>Screenshot</summary>

![Demo](/img/ui.jpg)

</details>

## Architecture

- **Frontend** (`frontend/`): plain HTML and JavaScript with Material Web components. It captures the microphone, camera, or screen, plays the model's audio and video, and shows the conversation.
- **Backend** (`backend/`): an aiohttp server that serves the frontend and proxies each session's WebSocket to the Live API, adding the OAuth token. The browser never sees the token.

Two transports are available:

- **WebSocket**: audio, camera frames (JPEG), and the model's audio and MP4 video all travel as JSON over the WebSocket.
- **WebRTC**: the WebSocket only carries setup and control messages; media flows over a WebRTC peer connection, which gives lower latency. Not every endpoint supports it. If it can't connect within 15 seconds, e.g. because the network blocks UDP, the app reconnects with media over the WebSocket for the rest of the session and says so in the chat log. The conversation continues if the server had already sent a resumption handle, otherwise it starts over. Later connections use the WebSocket right away, until you pick WebRTC in the Transport menu again, reload the page, or the computer goes offline and back online.

Both transports are tested in Chrome and Firefox. Safari support is intended but untested in Safari itself; the browser checks also run in WebKit, its engine, on Linux and macOS (see [Development](#development)).

## Coding agent skill

`.agents/skills/gemini-live-webrtc/` is an agent skill for adding Live API WebRTC to your own app: the integration steps, common mistakes, troubleshooting, and small voice and avatar examples. Coding agents that read `SKILL.md` skills, such as Antigravity, pick it up when you open this repository. To use it in another project, copy the folder into that project's `.agents/skills/`.

## Run locally

Requires Python 3.11 or later.

1. Install dependencies:

    ```sh
    python3 -m venv .venv
    source .venv/bin/activate
    pip install -r backend/requirements.txt
    ```

    On Windows, use `py -m venv .venv` and `.venv\Scripts\activate` for the first two.

1. Set up Application Default Credentials for an account with access to Vertex AI:

    ```sh
    gcloud auth application-default login
    ```

1. Start the server:

    ```sh
    python backend/main.py --project_id=YOUR_PROJECT_ID
    ```

1. Open http://localhost:8080 and click **Connect**.

### Server options

| Option | Default | Purpose |
| --- | --- | --- |
| `--project_id` | `$GOOGLE_CLOUD_PROJECT`, then `live-api-webrtc-testing` | Project used for Live API sessions and the function-call simulator. The Docker image takes it from `$PROJECT_ID` first, as in the [Cloud Run command](#deploy-to-cloud-run). |
| `--allowed_host_suffixes` | `.googleapis.com` | Upstream hosts the proxy may connect to. The proxy sends its access token to these hosts, so keep the list tight. Each entry is a domain matching itself and its subdomains (`example.com` and `.example.com` both match `live.example.com`, not `evilexample.com`). Upstream redirects aren't followed, so the token can't reach a host outside the list. |
| `--allowed_hosts` | none | Extra host names browsers may use to reach the server, such as a custom domain or the public host of a proxy that rewrites `Host`. localhost, IP addresses, this machine's names, and `*.run.app` on Cloud Run are always allowed. Entries are host names with an optional port (`demo.example.com:8443`); the server refuses to start on anything else, such as a URL. For pages on a listed host, an entry with a port admits only pages on that port (an origin without a port uses its scheme's default, 443 for `https`); an entry without a port admits the host on any port. `*` accepts any `Host` header, which turns off DNS-rebinding protection; pages served from another host are still refused unless that host is listed by name. |
| `--fr_simulator_model` | `gemini-3-flash-preview` | Model that simulates function responses. |
| `--fr_simulator_thinking_level` | `low` | Its thinking level; empty uses the model's default. |
| `--ws_heartbeat_s` | `20` | Seconds between WebSocket pings to the browser and to the Live API. Keeps quiet sessions (mic muted, text only) from being closed by proxies that drop idle connections, and ends a session whose browser or upstream has silently gone away. The browser also gets a `{"heartbeat": {}}` message every half interval, with `"awaiting_setup": true` in it until the setup message has arrived, so that the chat log can say when a voice sample or avatar image takes long to upload; after three intervals without any message (20-30 s by default; one and a half, 15 s, while a resume is being set up) the page treats the connection as lost and resumes the session. When the browser reports that the network is back, the page asks for a heartbeat at once and resumes if nothing arrives within 4 s. `0` disables all of these. |
| `--max_sessions` | `0` (no limit) | Most sessions held at once, counting ones still connecting. Further connects get HTTP 503 (the browser retries for about 6 seconds, or 30 when resuming, then shows the error). A session's slot frees when its browser disconnects, so a resume isn't refused while the old upstream connection finishes closing (at most 10 s), when the browser reconnects after its connection dropped (the server may not have noticed yet), or when the browser gives up before connecting (e.g. Disconnect while connecting, also while the server is still fetching a token or opening the upstream connection, which times out after 10 s, or a `/ws` handshake that fails or times out, as behind a proxy that drops WebSocket upgrades; a connect request the server is still handling then, or a retry of it, gets HTTP 409 and leaves no record); a session that never connects otherwise expires after 60 s. Set it on public deployments to bound the upstream connections one instance can be made to open. |
| `--idle_timeout_s` | `900` | The browser ends a session after this many seconds without conversation or user input (typing, clicks, speech the model answers), so an abandoned tab doesn't keep its upstream connection and `--max_sessions` slot. The frontend enforces it, since the proxy can't tell an idle session from an active one: WebRTC media bypasses it, and avatar video and an open microphone stream while nobody is there. `0` disables it. |
| `--debug` | off | Debug logging, including a preview of every proxied message. |
| `--host` | `127.0.0.1`; every interface on Cloud Run | Address to listen on. The server has no login and starts sessions on its own credentials, so by default only this machine can reach it; on Cloud Run (`$K_SERVICE` set) it listens on every interface. Pass `--host=0.0.0.0` (`::` for IPv6 too) to let other machines connect; browsers allow the microphone, camera, screen sharing, and audio playback only on HTTPS pages or `http://localhost`, so open it from another machine over HTTPS (e.g. behind a TLS proxy) or through an SSH tunnel (`ssh -L 8080:localhost:8080 <server>`, then http://localhost:8080). Over plain `http://<server IP>` the page says so when it loads. The Docker image passes `--host=0.0.0.0` so `docker run -p` can reach it; publish the port as `-p 127.0.0.1:8080:8080` to keep it local. |
| `PORT` (env) | `8080` | Port to listen on. |

The API and WebSocket only accept browser requests from the app's own pages, under an allowed host name, so other websites (including through DNS rebinding) can't use the server's credentials. Clients that send no `Origin` header, such as `scripts/smoke_test.py`, are allowed.

The page is served with a Content-Security-Policy (`CONTENT_SECURITY_POLICY` in `backend/main.py`) that allows scripts, styles, fonts and connections only from and to the app's own server, and stops other sites from framing it. Keep `frontend/index.html` free of inline `<script>` blocks and `on*` attributes: attach handlers in `initDOMEventListeners()` in `frontend/script.js`. A new script or font host has to be added to the policy; `test_index_html_has_nothing_the_csp_blocks` and the browser e2e catch what it blocks.

### Credentials

The backend tries, in order: Application Default Credentials through google-auth, then `gcloud auth application-default print-access-token`, then the LOAS helper `backend/common_bag_ws_proxy.par` if present. The gcloud fallback matters on machines with certificate-based access, where google-auth's own token refresh fails with "Account restricted" but gcloud works. The server log says which source it used. The source that worked moves to the front of that order for later fetches, and one whose token is rejected moves to the end. The token is cached and shared by all sessions and refreshed 2 minutes before it expires; if the refresh fails, or another session's refresh is still running after 15 s, the cached token keeps being used while it has more than 30 s left (with a warning in the log), since the Live API only checks it when a session opens. After a new `gcloud auth application-default login`, the next session uses the new account, without a restart. A token the Live API or the function-response simulator rejects (e.g. revoked) is dropped from the cache: after an HTTP 401 from the Live API handshake or the simulator, the call retries once with a new token; the Live API usually accepts the handshake and closes with 1008 "Request had invalid authentication credentials" instead, which ends that session, and the next session or simulator call fetches a new token. A session that can't get one within 15 s closes with "Server could not get Google Cloud credentials; see the server log" (each ADC request times out after 10 s), so the upstream handshake's 10 s still fits the browser's 30 s setup timeout.

### Outbound proxy

Behind a proxy, set `https_proxy` (or `all_proxy`): the token fetch, the Live API connection, and the function-response simulator all use it, and `no_proxy` exempts hosts. A proxy without a scheme (`proxy.corp:3128`) is taken as `http://`, as curl and requests do. They go through an HTTP proxy as CONNECT tunnels, so the proxy never sees the access token. A SOCKS proxy (`socks5://`) needs `pip install python-socks PySocks`, the first for the Live API connection and the second for the token fetch; the simulator can't use one, so simulated function calls fail. The local gateway used by the internal environments (`autopush-common` and the like) never uses a proxy. If the proxy refuses the tunnel, the session closes with the proxy's reason (e.g. `proxy rejected connection: HTTP 407`).

## Using the app

- **Connection**: pick the transport, location, environment (endpoint), and model, then **Connect**. Changing the environment adjusts the model to one it serves. In a window up to 800 px wide, where the settings are below the chat, Connect and Disconnect are at the bottom edge (under 560 px wide) or beside the connection status; on a phone up to 820 px high, to leave the message box in view, Connect moves back into the settings during a session and Disconnect to the top of the page. During a session the page asks the browser to keep the screen on, so a phone doesn't lock in the middle of a conversation; an abandoned session still ends after `--idle_timeout_s`.
- **Text**: type in the message box and press Enter; Shift+Enter starts a new line, and pasted text keeps its line breaks. The box grows with its text, up to five lines (it stays at one, which scrolls, in Safari before 26.2 and Firefox before 152). Messages and transcripts in Arabic, Persian or Hebrew run right to left.
- **Voice**: click the microphone button, or press Ctrl+D (⌘D on a Mac), to start or stop sending audio. Turning the mic off mid-sentence ends your turn, so the model answers what it heard rather than waiting for more. While the server's voice activity detection hears you speaking, a **hearing you** badge (an ear icon in windows up to 800 px wide or 900 px high) shows next to the connection status, so you can tell the mic reaches the model. While the system or the browser mutes the microphone (a mute key, the sound settings), the chat says so if the browser reports it (Chrome does; Firefox doesn't report the system's mute). Turn on input and output transcripts in **Advanced Settings** to see what was heard and said. With **Disable Audio Endpointing Detection** checked (in **Advanced Settings**), **Start speaking** and **Done speaking** mark your turn; Ctrl+Shift+D (⇧⌘D) does the same. If the model answers while you are still thinking, enter a longer **Pause That Ends Your Turn** there before connecting (1-2000 ms; blank, the default, leaves it to the server); its answers then start later. The shortcuts work anywhere on the page during a session; otherwise the keys keep their meaning in the browser.
- **The model's voice**: **Voice Name** under **Outputs** offers the Live API's 30 preset voices, each with its tone; a new choice applies from the next connection.
- **Speaker**: the **Speaker** menu under **Outputs** picks where the model's voice plays, also in the middle of a session. It appears once you have allowed the microphone, in Chrome and Edge on a computer; other browsers can't switch every kind of output, so use the system's sound settings there. If the speaker goes away, the page returns to the system's default until it is back.
- **Camera and screen**: the camera button sends your camera; the screen button shares a screen or window, and stops the share when clicked again (it's hidden in browsers that can't share, which includes most phones). Only one runs at a time. In a small window, on a tablet held upright, or with a landscape avatar in a window about as high as it is wide, the preview sits over the avatar's corner and shows only while one is on. If the microphone or camera stops on its own (unplugged, the browser's access to it turned off, or the mic's audio processing failing), the app turns its button off and says so. If the audio player fails, the chat says so and the player restarts.
- **Sampling rate** (in **Advanced Settings**, WebSocket transport only): how often buffered microphone audio (20-1000 ms, default 40) and camera or screen frames (100-60000 ms, default 1000) are sent. The Live API takes one frame per second, so a shorter video interval mostly costs upload. A shorter audio interval lets the model hear you sooner but adds some traffic: on an uplink under 300 kbit/s in a noisy place, 200 delays your speech less. Values outside the range are clamped to it and blank, zero or negative values use the default; the field then shows the value in use. A frame goes out in parts with your speech in between, and is skipped while the server hasn't received the one before, so a slow uplink lowers the frame rate instead of delaying your speech. WebRTC ignores these: it streams audio continuously and sends camera or screen video at up to 1 frame per second. The camera's picture keeps its full size unless the connection is slow.
- **Response type** (in **Model Behavior**): Video (avatar), Audio, or Text.
- **Branded voice**: upload an audio file (any format the browser can decode, up to 200 MB; of a longer file, the first 20 seconds after any silence at its start are used; converted to 24 kHz mono WAV; the page says "Reading" until that is done, and connecting earlier uses the voice selected before) or record one with **Create a new branded voice** (it uses the microphone selected in the **Microphone** menu; the dialog shows the time, Stop becomes available at 10 seconds, and the recording stops by itself at 20; if the microphone stops mid-take, a shorter take is discarded; a file or take that is all silence is refused; during a session, the model doesn't hear the take and is muted until it ends), then pick it in the **Voice** dropdown, or pick **None** to use the prebuilt voice. The Live API asks for a sample of 10 to 20 seconds. It is sent in the session's setup message, so changes apply to the next connection. The project must be allowlisted for replicated voice; otherwise the session closes with "not allowlisted for replicated voice".
- **Function calling**: upload a JSON list of function declarations (up to 512 KB); `fc_definition.json` is an example. `gemini-3.8-live` can use them at once when you upload them during a session, other models from the next connection. When the model calls a function, the backend asks `gemini-3-flash-preview` (with low thinking, about a second) to simulate a plausible response and sends it back to the model. The chat shows each call and its simulated result (the first 300 characters). With **Tool Behavior** set to BLOCKING (the default), the model waits for the result; with NON_BLOCKING the conversation goes on meanwhile, and **Scheduling** says what the model does when the result arrives: mention it once it is idle, interrupt itself, or only remember it (SILENT). A `behavior` in the file's own declaration takes precedence, and not every model supports both: `gemini-3.1-flash-live-preview` always waits for the result. The declarations stay for later connections, also after a reload of the tab, until you click **Remove**. Change the model with `--fr_simulator_model` and `--fr_simulator_thinking_level`. If the simulator doesn't answer within 25 seconds (the server's limit, which also frees the session's simulator for the next call; the browser stops waiting at 30), the model gets an error response instead; calls the server cancels (`toolCallCancellation`, e.g. when the user interrupts) are stopped and not answered.
- **Google Search**: on by default (**Enable Google Search**, under **Function call**). After an answer that used it, the chat links to the web pages the answer is based on and to the Google searches the model made.
- **Session resumption**: on by default. When the Live API announces it will close the connection (GoAway), the backend restarts (e.g. a deploy), or the connection to the backend, or the backend's to the Live API, drops (e.g. a network change) or goes silent (see `--ws_heartbeat_s`), or an established WebRTC connection fails, the app reconnects with the session's latest resumption handle and the conversation continues. It keeps trying to reach the backend, and through it the Live API, for about 30 seconds, also when the connection drops or goes silent again meanwhile, then ends the session with an error. The microphone, camera or screen share stays on across a resume, and an avatar you muted or paused stays that way. What you said last may be lost if the model hadn't finished answering it; the chat log then says to repeat it. After an error, **Connect** continues the conversation, and the chat log says so; to start a new one, first clear **Resumption Handle** under **Advanced Settings**. Automatic reconnects are limited to three a minute, so a server that keeps closing connections ends the session with an error instead of a reconnect loop. Disconnect ends the conversation; the chat log shows its handle, which you can enter under **Advanced Settings** before connecting to resume it. If that Connect fails or you cancel it, the handle stays in the field for another try.
- **Long sessions**: by the Live API's documentation, a session ends once the conversation fills the model's context window, after about 15 minutes with audio only and 2 with video. Check **Enable context window compression** under **Advanced Settings** (off by default) before connecting, and the server drops the oldest turns instead, so the session can go on but the model forgets how it began. The system instructions stay.
- **Proactive video**: check **Enable Proactive Video** under **Advanced Settings** (off by default) before connecting, and the model may comment on what the camera or the shared screen shows without being asked. It may also leave speech unanswered that isn't meant for it, because the setting turns on proactive audio too, which proactive video requires. Every frame can make the model generate, so a session can cost much more. Not every model supports it.
- **Affective dialog**: with `gemini-live-2.5-flash-native-audio`, check **Enable Affective Dialog** under **Advanced Settings** (off by default) before connecting, and the model takes your tone of voice into account when it answers. By the Live API's documentation it can produce unexpected results. The setting has no effect with other models.
- **Translation**: pick the model `gemini-4-live-translate`, one of its 78 languages under **Translation**, then **Connect** and turn on the microphone. The model translates while you talk, without waiting for you to finish, in your own voice or the preset one you pick under **Voice** (everyone who speaks then gets that voice); it stays silent when you already speak the target language, unless you check **Repeat Speech Already in the Target Language** (useful when two people share the microphone and the listener should hear everything; background noise may then be audible in the output). Use headphones, or the microphone may pick up the translation. The model is served only by the `prod` environment at the location `global`, over the WebSocket, so picking it sets these, and picking another model puts back what you had. Besides the language, the voice and that checkbox it uses only the system instructions (e.g. a glossary) and the transcripts: there is no avatar, branded voice, typed text, camera, screen or tools, and no response latency, since there are no turns. If the connection drops, a new session goes on translating. So far this was tested only against the mock, not the real model. **Enable Speech-to-Speech Translation** asks the other models to translate instead.
- **Custom avatar**: under **Avatar**, upload a PNG, JPEG or WebP image of up to 20 MB (recognized by its content, whatever its name; or use the bundled sample) to replace the stock "Piper" avatar from the next connection. The Live API asks for at least 704x1280 pixels (or 1280x704) and less than 5 MB; the page scales images over 2 MB down to about 1.2 megapixels (831x1478 at 9:16), so they also upload quickly. The project must be allowlisted for custom avatars; otherwise the session closes with "not allowlisted for customized avatar".
- **Slow connections**: over the WebSocket, the avatar's video comes at a fixed bitrate. If your connection can't carry it, answers come later and later; the chat then says so and names a **Video Bitrate** (**Advanced Settings**, for the next connection) that fits. The WebRTC transport adapts by itself.
- **Saving the chat**: the download button beside Send saves the chat log as a text file, system messages, the resumption handle and the addresses of Google Search sources included. Save it before you close the tab, or before you reload the page after **Disconnect**: the page doesn't keep the chat then.
- **Leaving the page**: a reload, Back or closing the tab ends the session, so during one the browser asks first (browsers on iPhone and iPad never ask). The page remembers the conversation's resumption handle in that tab (`sessionStorage`) and enters it again after a reload, unless you ended the session with **Disconnect**, so **Connect** continues the conversation, and a line in the chat says so. If the model hadn't finished answering what you said last, another line says that it may be lost. The chat log (its last 500 lines) comes back with the handle. Both stay in the tab until you click **Disconnect** during a session, clear the handle, or close the tab, so do one of these on a shared computer. Uploaded function declarations, a custom avatar image and the selected branded voice (your recording included) are kept the same way until you remove them, choose the stock avatar or **None**, or close the tab. A browser holds about 5 MB per tab, so a very large image may not fit; the chat then says to choose it again. Clear **Resumption Handle** under **Advanced Settings** first to start a new one.
- **Saving the avatar video**: with **Save avatar video** checked, the avatar's MP4 stream (WebSocket transport) is downloaded when you disconnect; WebRTC video can't be saved, and the chat says so when you connect. A session with several streams (e.g. after a resume) gets one chat link per part instead; the links hold the video in memory, so download the parts before you connect again or leave the page. The video is held in memory until then (about 1 MB per second), so saving stops at 512 MB (about 8-10 minutes) with a chat message; the video up to that point is still saved.
- **Metrics**: click or tap 📊 (or Tab to it and press Enter or Space; Escape closes it), or hover over it with a mouse, to see transport, bandwidth, frame rate, packet loss, token usage for the last turn, and response latency: the time from sending a message (for speech, from the server's end-of-speech signal, or the last input transcript if none arrives; with Start speaking, from Done speaking) to the model's first audio or text. Speech over an answer counts as a new turn, also when the answer goes on (interruption off).

The browser remembers the settings (in `localStorage`) for the next visit, except uploaded files, branded voices and the resumption handle, which only the tab remembers (of several branded voices, the selected one). To compare settings, open the app in several tabs: each keeps its own over a reload, and a new tab starts with the ones changed last. The microphone, camera and speaker you picked come back too. While one isn't connected, its menu shows the default, and it is selected again once you plug it in (a microphone or camera in use stays until you turn it off). **Reset all settings**, at the end of **Advanced Settings**, puts them back to their defaults; it is unavailable during a session.

The page is light or dark, as the system or the browser is set, and its text follows the browser's font size setting.

A session keeps the settings it was connected with. A setting changed meanwhile applies from the next connection, and the chat says so at the first such change. The exceptions are **System Instructions** (when you leave the field; clearing them waits for the next connection) and the uploaded function declarations, which `gemini-3.8-live` gets at once, except while translating; **Show input and avatar side by side** and **Speaker**, which act at once; and the sampling rates, which the next start of the microphone, camera or screen share uses.

A session with no conversation and no typing or clicking on the page for 15 minutes (`--idle_timeout_s`) ends with "Disconnected after 15 minutes without activity."; as after an error, **Connect** continues the conversation.

If a turn ends without its answer, or with only part of it, because the input or the answer was blocked or the model made an invalid function call, the chat says so with the Live API's reason, such as `PROHIBITED_INPUT_CONTENT`. When the model chooses not to answer (it wasn't being spoken to, or you hadn't finished), the chat stays quiet.

If the server ends a session, the app shows the close code and the reason the Live API gave, such as a missing model or a permission error. Errors from the server's own side (no credentials, a refused network connection, a failed simulator call) show only their type, since their text can name internal hosts or files; the server log has the detail. If the backend doesn't answer Connect within a second, the app sends the request again every second, in case the browser's open connections died (e.g. the network changed while the page was idle); a slow backend still gets 15 seconds to answer, and after 30 seconds without any answer the app shows "the server didn't answer within 15 s"; uploaded function declarations are sent again the same way, large ones less often; when the server is unreachable or answers 502-504, Connect is tried up to four times. The session then has 30 seconds to be set up, plus time to upload the voice sample and avatar image on a slow connection (about two minutes for the largest ones).

## Deploy to Cloud Run

```sh
gcloud run deploy SERVICE_NAME \
  --source . \
  --region us-central1 \
  --project YOUR_PROJECT_ID \
  --set-env-vars PROJECT_ID=YOUR_PROJECT_ID \
  --timeout 3600 \
  --concurrency 80 \
  --session-affinity
```

- `--timeout 3600`: Cloud Run ends a request, including a WebSocket, after the timeout. The default of 300 seconds cuts every session at 5 minutes.
- `--session-affinity`: keeps a browser's requests and its WebSocket on the same instance, which holds the session state.
- `--concurrency 80`: the most requests an instance handles at once. Each session's WebSocket counts as one for as long as the session lasts, so keep this well above the number of sessions you expect on an instance (and above `--max_sessions`, if you set it). At the limit, or at its CPU limit, Cloud Run sends an instance's further requests to another one, which doesn't know the session: function calls then fail with "Unknown session". An avatar session over the WebSocket takes roughly a tenth of a CPU core, mostly to compress the video; over WebRTC the media bypasses the server.
- The service account needs the Vertex AI User role (`roles/aiplatform.user`) in `PROJECT_ID`.
- Anyone who can reach the service can start sessions billed to your project. Add `--no-allow-unauthenticated` or put it behind IAP unless the demo is meant to be public.
- To open a service deployed with `--no-allow-unauthenticated`, run `gcloud run services proxy SERVICE_NAME --region us-central1 --project YOUR_PROJECT_ID` and go to http://localhost:8080. That proxy sends the service's own host name, so the server refuses the page unless you deploy with `--args=--allowed_hosts=localhost:8080`.
- To set [server options](#server-options), add `--args` with a comma-separated list, such as `--args=--max_sessions=10,--allowed_hosts=demo.example.com` for a session limit per instance and a custom domain. If an option itself needs a comma, choose another separator between carets: `"--args=^@^--allowed_hosts=demo.example.com,localhost:8080@--max_sessions=10"`. With `docker run`, put them after the image name. The server refuses to start if an argument isn't an option.
- The image holds a gzip copy of each frontend file, which cuts a first page load from about 680 kB to 215 kB. A server started from a checkout sends the files uncompressed.

## Development

```sh
pip install -r backend/requirements-dev.txt
python -m pytest                          # backend tests
ruff check backend scripts && ruff format --check backend scripts
pyright                                   # type check (config in pyproject.toml)
node --test frontend/tests/*.test.js      # frontend tests (Node 22+)
npm install && npm run lint               # ESLint on the frontend and scripts
npm run typecheck                         # TypeScript check of the frontend (tsconfig*.json)
```

The frontend files (except the Material Web bundle) are classic scripts sharing one global scope (see `frontend/index.html`), so a class one file uses from another is declared in `/* global */` and `/* exported */` comments at the top of each file; ESLint reports undeclared names.

The tests for `script.js` are split by feature: `script-session`, `script-turns`, `script-media`, `script-functions`, `script-voice` and `script-settings`, each ending in `.test.js`. Their shared fakes are in `script-helpers.js`. To test one feature, run its file, such as `node --test frontend/tests/script-media.test.js`.

`frontend/vendor/material-web.js` holds the Material Web components the page uses, bundled from the versions in `package-lock.json` so that the page needs no script CDN. To use another component, add it to the list in `scripts/build_material_web.js`, run `npm install && npm run build:material`, and commit the result. Do the same after updating `@material/web` or `esbuild`; CI fails if the bundle is out of date.

The fonts are served from `frontend/vendor/` too, so the page loads nothing from other sites and works where Google Fonts is blocked: Roboto for text, and Google's Material Icons (`class="material-icons"`) and Material Symbols (`md-icon` and `class="material-symbols-outlined"`), cut down to the icons the page uses. After using a new icon, run `npm run build:fonts`, which downloads all three again from Google Fonts, and commit the result; `fonts.test.js` fails until you do.

`npm run typecheck` runs `tsc` over the frontend scripts with no build or emit. Only files that start with `// @ts-check` report errors; every frontend script does, except the Material Web bundle. A new script needs that line and an entry in the config's `include`. Material Web elements (`md-outlined-select`, `md-checkbox`, ...) have no types here, so `script.js` reads their `value` and `checked` through `AppUI.getControl()`, typed as its `FormControl`. The check is strict about `null` but lets untyped parameters stay `any`. The worklets run in `AudioWorkletGlobalScope`, which has no DOM, so they are checked separately by `tsconfig.worklet.json` against `types/audioworklet.d.ts`; add a new worklet there, not to `tsconfig.json`.

`scripts/smoke_test.py` runs a real session through a running server, the way the browser does, and reports setup latency, media received, and the transcript:

```sh
python scripts/smoke_test.py --environment=prod-us-rep --model=gemini-3.8-live --modality=VIDEO
```

`scripts/browser_e2e.js` drives the app in headless Chrome (or Firefox, with `--browser=firefox`, or WebKit, with `--browser=webkit`) against a running server and a real endpoint: an accessibility audit (axe-core's WCAG 2.1 A/AA and best-practice rules on the idle page, the open settings, the branded-voice dialog, the message dialog and a connected session with a long chat, each at desktop and phone width so settings below the sidebar's fold are checked too, and the colors in the dark theme as well), the chat in view with a portrait avatar at nine window sizes from an upright iPad to a desktop, the chat in view on phones and in low windows with the camera's picture over the avatar, Connect and Disconnect in view at ten window sizes from a small phone to a laptop, the input preview and the chat both visible without the avatar pane at eleven window sizes, the page loading with no answer from any other site, every icon drawn from the app's icon fonts, status icons that stop pulsing when the OS asks for reduced motion, the mic level and the recording dialog visible in Windows High Contrast, settings and the picked microphone and speaker kept after a reload and put back by a reset, a chat line about settings changed during a session, system instructions and function declarations sent during one, a speaker picked in the middle of one, the keyboard shortcuts, a message with line breaks, a question before a reload ends a session, the conversation continued after that reload with its chat log, function declarations and avatar image, the chat saved as a text file, what a screen reader is told (the session's state and text answers once each, not transcripts of speech, and nothing lost or repeated around a dialog; the choice each menu shows), text turns over both transports, resumption, function calling, the sources of an answer from Google Search, a blocked answer, error reporting, and (with `--speech=file.wav`, Chrome only) a spoken turn through the fake microphone and one cut off by Mic off. Each scenario also fails on browser console errors or Content-Security-Policy violations, and an unknown flag stops the script rather than running with the defaults:

```sh
npm install
npm run e2e -- --server=http://localhost:8080 --speech=sample.wav
npx playwright-core install firefox  # once, for --browser=firefox
npm run e2e -- --server=http://localhost:8080 --browser=firefox
```

WebKit is Safari's engine, but Playwright's build of it isn't Safari: on Linux it has no camera, microphone or `MediaRecorder`, so the script gives the page a stand-in picture and tone on every system. GitHub Actions also runs it on Macs, with Apple's audio and video code; Apple's camera, microphone and permission code, and all of iOS, stay untested. Install it with `npx playwright-core install --with-deps webkit`.

`scripts/mock_live_api.py` stands in for the Live API, so sessions run without credentials or quota. The backend reaches the `autopush-common` environment over plain `ws://127.0.0.1:--common_bag_ws_port`, so point that port at the mock and run the e2e checks with `--mock`, which selects that environment:

```sh
python scripts/mock_live_api.py --port=8765 &
python backend/main.py --common_bag_ws_port=8765
npm run e2e -- --server=http://localhost:8080 --mock
```

The mock answers each text turn with a short tone, a transcript that repeats the conversation so far, and a resumption handle; says a few words and calls a declared function when a turn names it; sends a source and a search query for a turn with the word "search", if Google Search is on; rejects models named `no-such-*` with close code 1008; and takes `/goaway [seconds]`, `/close <code> [reason]`, `/drop [seconds]` (the connection is lost without a close, and new ones fail for that long) and `/block <reason>` (a turn that ends without an answer) as turns. It sends no avatar video and no WebRTC answer, so with `--mock` the e2e checks expect audio-only replies and the fallback to WebSocket media instead. They also answer the function-response simulator in the browser (in the app it's a Gemini call, which needs credentials), add GoAway scenarios (a resume, and the reconnect limit) and lost-connection ones (dropped, on either side of the backend, gone silent, dead once the network is back, and a WebRTC connection that fails or never connects, answered by a peer in the page), and skip the spoken turn, since the mock ignores audio. A scenario that passes with checks left out prints `PASS*` and names them. `backend/tests/test_mock_live_api.py` runs sessions through the proxy to the mock. `backend/tests/test_notebook.py` runs the branded-voice notebook against it.

GitHub Actions runs lint, the unit tests, the browser e2e checks (in Chrome, Firefox and WebKit) and `scripts/smoke_test.py` against the mock, the smoke test again with the server on Windows, and a container build on every push. A separate workflow, `macOS`, runs the smoke test, the e2e checks in WebKit and the backend's unit tests on Apple silicon and Intel Macs; it fails without having run anything when GitHub has no Mac free, so read its annotations before looking for a bug. A failed e2e scenario and the server's last warnings also appear as annotations on the run, which anyone can read, unlike the job log. The checks against a real endpoint run locally. The lint, type-check and test tools are pinned (`backend/requirements-dev.txt`, `package-lock.json`) so a new release can't turn CI red on its own; Dependabot proposes monthly bumps as pull requests (`.github/dependabot.yml`).

### Files

| Path | Contents |
| --- | --- |
| `backend/main.py` | HTTP routes, endpoint validation, function-call simulator. |
| `backend/websocket_handler.py` | Proxy between the browser and Live API WebSockets. |
| `backend/get_credentials.py` | Access token sources and caching. |
| `backend/session_management.py` | Per-session state. |
| `frontend/index.html` | Page layout and settings. |
| `frontend/script.js` | UI logic: connect, media controls, chat. |
| `frontend/vendor/` | Material Web components and fonts with their licenses, built by `scripts/build_material_web.js` and `scripts/build_fonts.js`. |
| `frontend/gemini-live-api.js` | Live API client: setup message, message parsing, reconnects. |
| `frontend/live-media-manager.js` | Microphone, camera, screen, audio and video playback, WebRTC. |
| `frontend/pcm-processor.js`, `frontend/input-processor.js` | Audio worklets for playback and capture. |
| `feature/Live_API_Branded_Voice.ipynb` | Notebook showing branded voice through the API directly. |
| `.agents/skills/gemini-live-webrtc/` | Agent skill for adding Live API WebRTC to other apps. |
