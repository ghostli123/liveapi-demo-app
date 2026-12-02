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
import ipaddress
import json
import math
import re
import sys
import time
import uuid
from urllib.parse import urlsplit, urlunsplit

import aiohttp

_ASCII_WHITESPACE = " \t\r\n"
_HOSTNAME_RE = re.compile(
    r"^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_LOCATION_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$")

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


def _has_control_or_space(value: str) -> bool:
    return any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _ws_url(server: object, session_id: str) -> str:
    """Builds the /ws URL from an http(s) server URL."""
    if not isinstance(server, str):
        raise ValueError(
            f"--server must be an http:// or https:// URL (got {server!r})"
        )
    stripped = server.strip(_ASCII_WHITESPACE)
    if _has_control_or_space(stripped):
        raise ValueError(
            f"--server must be an http:// or https:// URL (got {server!r})"
        )
    try:
        stripped.encode("utf-8")
    except UnicodeEncodeError as err:
        raise ValueError(
            f"--server must be an http:// or https:// URL (got {server!r})"
        ) from err
    try:
        parts = urlsplit(stripped)
    except ValueError as err:
        raise ValueError(
            f"--server must be an http:// or https:// URL (got {server!r})"
        ) from err
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.hostname:
        raise ValueError(
            f"--server must be an http:// or https:// URL (got {server!r})"
        )
    hostport = parts.netloc.rsplit("@", 1)[-1]
    if hostport.startswith("["):
        try:
            ipaddress.IPv6Address(parts.hostname)
        except ValueError as err:
            raise ValueError(
                f"--server must be an http:// or https:// URL (got {server!r})"
            ) from err
    else:
        try:
            parts.hostname.encode("idna")
        except UnicodeError as err:
            raise ValueError(
                f"--server must be an http:// or https:// URL (got {server!r})"
            ) from err
    if parts.netloc.endswith(":"):
        raise ValueError(f"--server has an invalid port (got {server!r})")
    try:
        port = parts.port
    except ValueError as err:
        raise ValueError(f"--server has an invalid port (got {server!r})") from err
    if port == 0:
        raise ValueError(f"--server has an invalid port (got {server!r})")
    if parts.query or parts.fragment or "?" in stripped or "#" in stripped:
        raise ValueError(
            f"--server must not include a query or fragment (got {server!r})"
        )
    ws_scheme = "wss" if scheme == "https" else "ws"
    path = parts.path.rstrip("/") + "/ws"
    return urlunsplit((ws_scheme, parts.netloc, path, f"session_id={session_id}", ""))


def _validate_timeout(timeout: object) -> float:
    """Validates --timeout as a finite positive number of seconds."""
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        raise ValueError(
            f"--timeout must be a finite positive number (got {timeout!r})"
        )
    value = float(timeout)
    if not math.isfinite(value) or value <= 0:
        raise ValueError(
            f"--timeout must be a finite positive number (got {timeout!r})"
        )
    return value


def _validate_environment(environment: object) -> str:
    """Normalizes and validates --environment as a known name or ASCII hostname."""
    if not isinstance(environment, str):
        raise ValueError(
            f"--environment must be a known environment or hostname (got {environment!r})"
        )
    stripped = environment.strip(_ASCII_WHITESPACE)
    if not stripped or not stripped.isascii():
        raise ValueError(
            f"--environment must be a known environment or hostname (got {environment!r})"
        )
    normalized = stripped.lower()
    if (
        normalized in ENVIRONMENT_ENDPOINTS
        or normalized in COMMON_BAG_ENVIRONMENTS
        or _HOSTNAME_RE.fullmatch(normalized)
    ):
        return normalized
    raise ValueError(
        f"--environment must be a known environment or hostname (got {environment!r})"
    )


def _validate_location(location: object) -> str:
    """Normalizes and validates --location as an ASCII GCP region name."""
    if not isinstance(location, str):
        raise ValueError(f"--location must be a valid region (got {location!r})")
    stripped = location.strip(_ASCII_WHITESPACE)
    if not stripped.isascii() or not _LOCATION_RE.fullmatch(stripped.lower()):
        raise ValueError(f"--location must be a valid region (got {location!r})")
    return stripped.lower()


def _validate_model(model: object) -> str:
    """Strips and validates --model as a single non-empty ASCII model name."""
    if not isinstance(model, str):
        raise ValueError(f"--model must be a valid model name (got {model!r})")
    stripped = model.strip(_ASCII_WHITESPACE)
    if not stripped.isascii() or ".." in stripped or not _MODEL_RE.fullmatch(stripped):
        raise ValueError(f"--model must be a valid model name (got {model!r})")
    return stripped


def _sanitize_text(text: str) -> str:
    """Replaces lone UTF-16 surrogates so strict UTF-8 output never fails."""
    if text.isascii():
        return text
    return text.encode("utf-8", errors="replace").decode("utf-8")


def _format_error(err: BaseException) -> str:
    """Formats an exception as a single non-empty line for FAIL output."""
    detail = _sanitize_text(" ".join(str(err).split()))
    return detail or type(err).__name__


def _trimmed_str(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _server_content(message: dict) -> dict:
    content = message.get("serverContent") or message.get("server_content")
    return content if isinstance(content, dict) else {}


def is_turn_complete(message: dict) -> bool:
    """Returns True when a server message signals the end of a model turn."""
    content = _server_content(message)
    return bool(content.get("turnComplete") or content.get("turn_complete"))


def summarize(message: dict, stats: dict) -> None:
    """Folds one server message into the running stats."""
    content = _server_content(message)
    turn = content.get("modelTurn") or content.get("model_turn")
    parts = turn.get("parts") if isinstance(turn, dict) else None
    if isinstance(parts, list):
        for part in parts:
            if not isinstance(part, dict):
                continue
            text = part.get("text")
            if isinstance(text, str):
                stats["text"].append(_sanitize_text(text))
            inline = part.get("inlineData") or part.get("inline_data")
            if isinstance(inline, dict):
                raw_mime = _trimmed_str(inline.get("mimeType")) or _trimmed_str(
                    inline.get("mime_type")
                )
                mime = raw_mime.lower()
                kind = "video" if mime.startswith(("video/", "image/")) else "audio"
                stats[f"{kind}_chunks"] += 1
                data = inline.get("data")
                if isinstance(data, str):
                    stats[f"{kind}_bytes"] += len(data) * 3 // 4
    for key in ("outputTranscription", "output_transcription"):
        transcription = content.get(key)
        if isinstance(transcription, dict):
            text = transcription.get("text")
            if isinstance(text, str) and text:
                stats["transcript"].append(_sanitize_text(text))


_DISCONNECT_TIMEOUT_S = 2.0


async def _close_ws(ws: aiohttp.ClientWebSocketResponse, timeout: float) -> None:
    """Closes the WebSocket without waiting past the configured timeout."""
    if ws.closed:
        return
    try:
        async with asyncio.timeout(min(timeout, _DISCONNECT_TIMEOUT_S)):
            await ws.close()
    except (aiohttp.ClientError, TimeoutError, OSError):
        pass


async def _release_pending_session(
    http: aiohttp.ClientSession,
    server: str,
    session_id: str,
    timeout: float,
) -> None:
    """Best-effort disconnect to free a pending backend session before /ws opens."""
    try:
        async with asyncio.timeout(min(timeout, _DISCONNECT_TIMEOUT_S)):
            async with http.post(
                f"{server}/api/control",
                json={"command": "disconnect", "session_id": session_id},
            ) as resp:
                await resp.read()
    except (aiohttp.ClientError, TimeoutError, OSError):
        pass


async def run(args: argparse.Namespace) -> int:
    session_id = str(uuid.uuid4())
    try:
        ws_url = _ws_url(args.server, session_id)
        timeout = _validate_timeout(args.timeout)
        environment = _validate_environment(args.environment)
        location = _validate_location(args.location)
        model_name = _validate_model(args.model)
    except ValueError as err:
        print(f"FAIL: {err}")
        return 1
    endpoint = ENVIRONMENT_ENDPOINTS.get(environment, environment)
    is_common_bag = environment in COMMON_BAG_ENVIRONMENTS
    server = args.server.strip(_ASCII_WHITESPACE).rstrip("/")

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
    ws_opened = False
    ws_error: str | None = None
    phase = "/api/control"

    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None)) as http:
        try:
            async with asyncio.timeout(timeout) as deadline:
                async with http.post(
                    f"{server}/api/control",
                    json={
                        "command": "connect",
                        "session_id": session_id,
                        "endpoint": endpoint,
                        "location": location,
                    },
                ) as resp:
                    raw = await resp.text(errors="replace")
                    try:
                        body = json.loads(raw)
                    except (ValueError, RecursionError):
                        body = None
                    display = body if body is not None else raw.strip()[:300]
                    print(
                        _sanitize_text(
                            f"control: HTTP {resp.status} {display}".rstrip()
                        )
                    )
                    if resp.status != 200 or not isinstance(body, dict):
                        if resp.status == 200:
                            print("FAIL: /api/control did not return a JSON object")
                        return 1
                    pending_session = True
                raw_project_id = body.get("project_id")
                if is_common_bag:
                    model = f"models/{model_name}"
                else:
                    if (
                        not isinstance(raw_project_id, str)
                        or not raw_project_id.strip()
                    ):
                        print("FAIL: /api/control did not return a valid project_id")
                        return 1
                    project_id = raw_project_id.strip()
                    model = (
                        f"projects/{project_id}/locations/{location}"
                        f"/publishers/google/models/{model_name}"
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
                async with http.ws_connect(ws_url, max_msg_size=64 * 1024 * 1024) as ws:
                    pending_session = False
                    ws_opened = True
                    phase = "/ws"
                    try:
                        await ws.send_str(json.dumps(setup))
                        while True:
                            msg = await ws.receive()
                            if msg.type == aiohttp.WSMsgType.BINARY:
                                print(
                                    "FAIL: received a binary frame; the browser ignores those"
                                )
                                return 1
                            if msg.type == aiohttp.WSMsgType.CLOSE:
                                close_reason = _sanitize_text(msg.extra or "")
                                break
                            if msg.type == aiohttp.WSMsgType.ERROR:
                                err = (
                                    msg.data
                                    if isinstance(msg.data, BaseException)
                                    else ws.exception()
                                )
                                if err is not None:
                                    ws_error = f"{phase} failed: {_format_error(err)}"
                                break
                            if msg.type != aiohttp.WSMsgType.TEXT:
                                break
                            try:
                                data = json.loads(msg.data)
                            except (ValueError, RecursionError):
                                print(
                                    f"FAIL: received non-JSON text frame: "
                                    f"{_sanitize_text(msg.data.strip()[:300])}"
                                )
                                return 1
                            if not isinstance(data, dict):
                                print(
                                    f"FAIL: received non-object JSON frame: "
                                    f"{type(data).__name__}"
                                )
                                return 1
                            if "setupComplete" in data or "setup_complete" in data:
                                setup_complete = True
                                print(
                                    f"setupComplete after {time.monotonic() - start:.2f}s"
                                )
                                await ws.send_str(
                                    json.dumps(
                                        {
                                            "client_content": {
                                                "turns": [
                                                    {
                                                        "role": "user",
                                                        "parts": [
                                                            {"text": args.prompt}
                                                        ],
                                                    }
                                                ],
                                                "turn_complete": True,
                                            }
                                        }
                                    )
                                )
                                continue
                            before = stats["audio_chunks"] + stats["video_chunks"]
                            summarize(data, stats)
                            if first_media_s is None and before < (
                                stats["audio_chunks"] + stats["video_chunks"]
                            ):
                                first_media_s = time.monotonic() - start
                            if is_turn_complete(data):
                                turn_complete = True
                                break
                    finally:
                        close_code = ws.close_code
                        if not deadline.expired():
                            deadline.reschedule(None)
                        await _close_ws(ws, timeout)
        except TimeoutError:
            if not ws_opened:
                print(f"FAIL: {phase} timed out after {timeout}s")
                return 1
            print(f"timed out after {timeout}s")
        except (aiohttp.ClientError, OSError) as err:
            detail = _format_error(err)
            if not ws_opened:
                print(f"FAIL: {phase} failed: {detail}")
                return 1
            ws_error = f"{phase} failed: {detail}"
        finally:
            if pending_session:
                await _release_pending_session(http, server, session_id, timeout)

        print(f"close code: {close_code} {close_reason}".rstrip())
        print(
            f"audio: {stats['audio_chunks']} chunks / {stats['audio_bytes']} B, "
            f"video: {stats['video_chunks']} chunks / {stats['video_bytes']} B"
        )
        if first_media_s is not None:
            print(f"first media after {first_media_s:.2f}s")
        if stats["text"]:
            print("text:", _sanitize_text("".join(stats["text"])[:300]))
        if stats["transcript"]:
            print("transcript:", _sanitize_text("".join(stats["transcript"])[:300]))

    if ws_error is not None:
        print(f"FAIL: {ws_error}")
        return 1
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
