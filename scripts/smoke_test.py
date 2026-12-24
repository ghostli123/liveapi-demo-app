"""End-to-end smoke test for a running demo backend.

Drives the backend the same way the browser does: POST /api/control to create
a session, open /ws, send a setup message and one text turn, then report what
came back. Exits non-zero if the session never completes setup or a turn.

    python scripts/smoke_test.py --server=http://localhost:8080 \
        --environment=prod --location=us-central1 \
        --model=gemini-live-2.5-flash-native-audio --modality=AUDIO
"""

import argparse
import asyncio
import json
import sys
import time
import uuid
from urllib.parse import urlsplit, urlunsplit

import aiohttp

# Mirrors GeminiLiveAPI.setApiHost() in frontend/gemini-live-api.js.
ENVIRONMENT_ENDPOINTS = {
    "autopush": "autopush-aiplatform.sandbox.googleapis.com",
    "staging": "staging-aiplatform.sandbox.googleapis.com",
    "prod": "aiplatform.googleapis.com",
    "autopush-us-rep": "autopush-aiplatform.us.rep.sandbox.googleapis.com",
    "staging-us-rep": "staging-aiplatform.us.rep.sandbox.googleapis.com",
    "prod-us-rep": "aiplatform.us.rep.googleapis.com",
}
COMMON_BAG_ENVIRONMENTS = (
    "autopush-common",
    "staging-common",
    "autopush-vertex-bidi",
    "autopush-vertex-us-bidi",
)

# How long to wait for the server when ending or giving up a session.
_DISCONNECT_TIMEOUT_S = 2.0


def _ws_url(server: str, session_id: str) -> str:
    """Builds the /ws URL from an http(s) server URL."""
    parts = urlsplit(server)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError(
            f"--server must be an http:// or https:// URL (got {server!r})"
        )
    if parts.query or parts.fragment:
        raise ValueError(
            f"--server must not include a query or fragment (got {server!r})"
        )
    ws_scheme = "wss" if parts.scheme == "https" else "ws"
    return urlunsplit(
        (ws_scheme, parts.netloc, f"{parts.path}/ws", f"session_id={session_id}", "")
    )


def _field(obj: dict, camel: str, snake: str):
    """Reads a server message field, which the browser accepts in either case."""
    value = obj.get(camel)
    return obj.get(snake) if value is None else value


def _server_content(message: dict) -> dict:
    return _field(message, "serverContent", "server_content") or {}


def is_turn_complete(message: dict) -> bool:
    """Returns True when a server message signals the end of a model turn."""
    return bool(_field(_server_content(message), "turnComplete", "turn_complete"))


def summarize(message: dict, stats: dict) -> None:
    """Folds one server message into the running stats."""
    content = _server_content(message)
    turn = _field(content, "modelTurn", "model_turn") or {}
    for part in turn.get("parts") or []:
        if part.get("text"):
            stats["text"].append(part["text"])
        inline = _field(part, "inlineData", "inline_data")
        if inline:
            mime = _field(inline, "mimeType", "mime_type") or ""
            kind = "video" if mime.startswith(("video/", "image/")) else "audio"
            stats[f"{kind}_chunks"] += 1
            stats[f"{kind}_bytes"] += len(inline.get("data") or "") * 3 // 4
    transcription = _field(content, "outputTranscription", "output_transcription") or {}
    if transcription.get("text"):
        stats["transcript"].append(transcription["text"])


async def _release_pending_session(
    http: aiohttp.ClientSession, server: str, session_id: str
) -> None:
    """Best-effort disconnect to free a pending backend session before /ws opens."""
    try:
        async with asyncio.timeout(_DISCONNECT_TIMEOUT_S):
            async with http.post(
                f"{server}/api/control",
                json={"command": "disconnect", "session_id": session_id},
            ) as resp:
                await resp.read()
    except (aiohttp.ClientError, TimeoutError):
        pass


async def run(args: argparse.Namespace) -> int:
    session_id = str(uuid.uuid4())
    server = args.server.strip().rstrip("/")
    try:
        ws_url = _ws_url(server, session_id)
    except ValueError as err:
        print(f"FAIL: {err}")
        return 1
    # The server checks the endpoint and location, and says what's wrong.
    endpoint = ENVIRONMENT_ENDPOINTS.get(args.environment, args.environment)

    stats = {
        "text": [],
        "transcript": [],
        "audio_chunks": 0,
        "audio_bytes": 0,
        "video_chunks": 0,
        "video_bytes": 0,
    }
    setup_complete = turn_complete = False
    close_code = None
    close_reason = ""
    first_media_s = None
    pending_session = False
    phase = "/api/control"

    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None)) as http:
        try:
            async with asyncio.timeout(args.timeout):
                async with http.post(
                    f"{server}/api/control",
                    json={
                        "command": "connect",
                        "session_id": session_id,
                        "endpoint": endpoint,
                        "location": args.location,
                    },
                ) as resp:
                    raw = await resp.text(errors="replace")
                    try:
                        body = json.loads(raw)
                    except json.JSONDecodeError:
                        body = None
                    display = body if body is not None else raw.strip()[:300]
                    print(f"control: HTTP {resp.status} {display}".rstrip())
                    if resp.status != 200:
                        return 1
                    if not isinstance(body, dict):
                        print("FAIL: /api/control did not return a JSON object")
                        return 1
                    pending_session = True
                if args.environment in COMMON_BAG_ENVIRONMENTS:
                    model = f"models/{args.model}"
                else:
                    model = (
                        f"projects/{body['project_id']}/locations/{args.location}"
                        f"/publishers/google/models/{args.model}"
                    )
                setup = {
                    "setup": {
                        "model": model,
                        "generation_config": {"response_modalities": [args.modality]},
                        "output_audio_transcription": {},
                    }
                }
                if args.modality == "VIDEO":
                    setup["setup"]["avatar_config"] = {"avatar_name": "Piper"}

                start = time.monotonic()
                phase = "/ws connect"
                async with http.ws_connect(
                    ws_url,
                    max_msg_size=64 * 1024 * 1024,
                    # Pyright can't see fields that aiohttp declares with attr.ib().
                    timeout=aiohttp.ClientWSTimeout(
                        ws_close=_DISCONNECT_TIMEOUT_S  # pyright: ignore[reportCallIssue]
                    ),
                ) as ws:
                    pending_session = False
                    phase = "/ws"
                    await ws.send_str(json.dumps(setup))
                    while True:
                        msg = await ws.receive()
                        if msg.type == aiohttp.WSMsgType.BINARY:
                            print(
                                "FAIL: received a binary frame; the browser ignores those"
                            )
                            return 1
                        if msg.type == aiohttp.WSMsgType.CLOSE:
                            close_reason = msg.extra or ""
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            break
                        data = json.loads(msg.data)
                        if _field(data, "setupComplete", "setup_complete") is not None:
                            setup_complete = True
                            print(
                                f"setupComplete after {time.monotonic() - start:.2f}s"
                            )
                            turn = {"role": "user", "parts": [{"text": args.prompt}]}
                            await ws.send_str(
                                json.dumps(
                                    {
                                        "client_content": {
                                            "turns": [turn],
                                            "turn_complete": True,
                                        }
                                    }
                                )
                            )
                            continue
                        summarize(data, stats)
                        if first_media_s is None and (
                            stats["audio_chunks"] or stats["video_chunks"]
                        ):
                            first_media_s = time.monotonic() - start
                        if is_turn_complete(data):
                            turn_complete = True
                            break
                    close_code = ws.close_code
        except TimeoutError:
            if phase != "/ws":
                print(f"FAIL: {phase} timed out after {args.timeout}s")
                return 1
            print(f"timed out after {args.timeout}s")
        except aiohttp.ClientError as err:
            print(f"FAIL: {phase} failed: {err}")
            return 1
        finally:
            if pending_session:
                await _release_pending_session(http, server, session_id)

    print(f"close code: {close_code} {close_reason}".rstrip())
    print(
        f"audio: {stats['audio_chunks']} chunks / {stats['audio_bytes']} B, "
        f"video: {stats['video_chunks']} chunks / {stats['video_bytes']} B"
    )
    if first_media_s is not None:
        print(f"first media after {first_media_s:.2f}s")
    if stats["text"]:
        print("text:", "".join(stats["text"])[:300])
    if stats["transcript"]:
        print("transcript:", "".join(stats["transcript"])[:300])

    if not setup_complete:
        print("FAIL: no setupComplete")
        return 1
    if not turn_complete:
        print("FAIL: no turnComplete")
        return 1
    print("PASS")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="End-to-end smoke test.")
    parser.add_argument("--server", default="http://localhost:8080")
    parser.add_argument("--environment", default="prod")
    parser.add_argument("--location", default="us-central1")
    parser.add_argument("--model", default="gemini-live-2.5-flash-native-audio")
    parser.add_argument(
        "--modality", default="AUDIO", choices=["AUDIO", "VIDEO", "TEXT"]
    )
    parser.add_argument("--prompt", default="Say hello in one short sentence.")
    parser.add_argument("--timeout", type=float, default=60)
    sys.exit(asyncio.run(run(parser.parse_args())))


if __name__ == "__main__":
    main()
