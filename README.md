# Gemini Live API Demo

A web app for talking to Gemini through the [Gemini Live API](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/multimodal-live) with your voice, camera, or screen. The model can answer with audio, text, or a talking avatar video.

<details>
<summary>Screenshot</summary>

![Demo](/img/ui.jpg)

</details>

What it shows:

- Voice, text, camera and screen sharing, over WebRTC or a WebSocket
- Avatar video, 30 preset voices, a branded voice, and a custom avatar
- Function calling (with simulated results) and Google Search
- Sessions that continue after a dropped connection or a page reload
- Live speech translation

The [user guide](docs/user-guide.md) explains the features and settings.

## Run locally

Requires Python 3.11 or later and a Google Cloud project with Vertex AI enabled.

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

1. Open http://localhost:8080, click **Connect**, then turn on the microphone or type a message.

To look around without a Google Cloud project, do step 1 and then [use the mock Live API](docs/development.md#the-mock-live-api), which only repeats what you type.

To change the port, set the `PORT` environment variable. [Running the server](docs/server.md) covers the other options, credentials, access from other machines, and outbound proxies.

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

- The service account needs the Vertex AI User role (`roles/aiplatform.user`) in `PROJECT_ID`.
- **Anyone who can reach the service can start sessions billed to your project.** Add `--no-allow-unauthenticated` or put it behind IAP unless the demo is meant to be public.

[Cloud Run details](docs/server.md#cloud-run) explains these flags, how to open a private service, and how to set server options.

## How it works

- **Frontend** (`frontend/`): plain HTML and JavaScript with Material Web components. It captures the microphone, camera, or screen, plays the model's audio and video, and shows the conversation.
- **Backend** (`backend/`): an aiohttp server that serves the frontend and proxies each session's WebSocket to the Live API, adding the OAuth token. The browser never sees the token.

There are two transports:

- **WebRTC** (the default): media flows over a peer connection between the browser and the Live API, which gives lower latency. The WebSocket carries only setup and control messages.
- **WebSocket**: audio, camera frames (JPEG), and the model's audio and MP4 video all travel as JSON through the backend. The app switches to it when WebRTC can't connect.

Both are tested in Chrome and Firefox. Firefox needs version 148 or later: older ones refuse the microphone over the WebSocket. Safari should work but is untested; the browser checks also run in WebKit, its engine.

| Path | Contents |
| --- | --- |
| `backend/main.py` | HTTP routes, endpoint validation, function-call simulator. |
| `backend/websocket_handler.py` | Proxy between the browser and Live API WebSockets. |
| `backend/get_credentials.py` | Access token sources and caching. |
| `backend/session_management.py` | Per-session state. |
| `backend/cloud_logging.py` | Log format on Cloud Run. |
| `frontend/index.html` | Page layout and settings. |
| `frontend/script.js` | UI logic: connect, media controls, chat. |
| `frontend/gemini-live-api.js` | Live API client: setup message, message parsing, reconnects. |
| `frontend/live-media-manager.js` | Microphone, camera, screen, audio and video playback, WebRTC. |
| `frontend/pcm-processor.js`, `frontend/input-processor.js` | Audio worklets for playback and capture. |
| `frontend/vendor/` | Material Web components and fonts, with their licenses. |
| `scripts/` | Smoke test, browser checks, mock Live API, and vendor builds. |
| `feature/Live_API_Branded_Voice.ipynb` | Notebook showing branded voice through the API directly. |
| `.agents/skills/gemini-live-webrtc/` | Agent skill for adding Live API WebRTC to other apps. |

To change the code, start with the [development guide](docs/development.md).

## Coding agent skill

`.agents/skills/gemini-live-webrtc/` is an agent skill for adding Live API WebRTC to your own app: the integration steps, common mistakes, troubleshooting, and small voice and avatar examples. Coding agents that read `SKILL.md` skills, such as Antigravity, pick it up when you open this repository. To use it in another project, copy the folder into that project's `.agents/skills/`.
