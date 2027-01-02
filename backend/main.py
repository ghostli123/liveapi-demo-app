"""Backend for the Gemini Live API demo: serves the frontend and proxies sessions."""

import asyncio
import functools
import ipaddress
import json
import math
import os
import re
import signal
import socket
import subprocess
import sys
import threading
from typing import Any, Callable, Coroutine, TypeGuard
import urllib.parse

from aiohttp import encode_basic_auth, web
from absl import app, flags, logging
from google import genai
from google.genai import errors as genai_errors
import websockets
import yarl

import cloud_logging
import get_credentials
import session_management
import websocket_handler

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# Navigate to the frontend folder (assuming it's a sibling to the backend folder)
FRONTEND_DIR = os.path.join(BASE_DIR, "..", "frontend")
COMMON_BAG_PROXY_PAR = os.path.join(BASE_DIR, "common_bag_ws_proxy.par")
# Constants
SERVICE_URL = "wss://{host}/ws/google.cloud.aiplatform.internal.LlmBidiService/BidiGenerateContent"
COMMON_BAG_ENVIRONMENTS = frozenset(
    {
        "autopush-common",
        "staging-common",
        "autopush-vertex-bidi",
        "autopush-vertex-us-bidi",
    }
)
# Global Vertex hosts. For the "us" and "eu" multi-regions they map to
# {prefix}aiplatform.{location}.rep.{rest}.
VERTEX_HOSTS = frozenset(
    {
        "autopush-aiplatform.sandbox.googleapis.com",
        "staging-aiplatform.sandbox.googleapis.com",
        "aiplatform.googleapis.com",
    }
)
DEFAULT_PROJECT_ID = "live-api-webrtc-testing"
DEFAULT_PORT = 8080
# Preview models are served from the global endpoint only, whatever the
# Live API session's location.
FR_SIMULATOR_LOCATION = "global"
FR_SIMULATOR_HOST = "aiplatform.googleapis.com"
FR_SIMULATOR_PROMPT = """
You're a function response simulator, your job is to provide a simulated function response, you'll be provided with all function names and their descriptions.

Then you'll be given a function name to be triggered and input arguments. You should generate a function response based your understanding of the function.

Answer with one JSON object and nothing else. If a function response should follow a specific format, it will be described in the function description. If you cannot find any function response format, use the fields that you think best fit the function response.

Always add these fields to the object, so that the model that called the function knows how to go on:
- "status": "ok", "no_results", "invalid_argument" or another short code.
- "retryable": false if the same call, or one with slightly different arguments, would give no better result, else true.
- "message": one sentence that says what happened and, unless the status is "ok", what to tell or ask the user.

If there are any issues with the arguments, such as type is incorrect, required arguments not provided, in these kind of cases, the status is "invalid_argument", "retryable" is false, and the message names the argument. Add "valid_options", a list, if only certain values are allowed.

"""
# Deadline for one fr_generate request, waiting for its turn included. Under
# the browser's 30 s (FUNCTION_RESPONSE_TIMEOUT_MS in script.js), so the user
# sees why the call failed.
FR_SIMULATOR_TIMEOUT_S = 25
# Max size of one WebSocket message from the browser (custom avatar images are large).
MAX_CLIENT_MESSAGE_BYTES = 64 * 1024 * 1024
# A session record is removed if its WebSocket doesn't open within this time.
PENDING_SESSION_TTL_S = 60
# How long shutdown waits for handlers after closing sessions. Cloud Run sends
# SIGKILL 10 s after SIGTERM.
SHUTDOWN_TIMEOUT_S = 5
# How long shutdown waits for the local Common BAG gateway to exit after
# SIGTERM before escalating to SIGKILL (fits inside Cloud Run's 10 s budget
# alongside SHUTDOWN_TIMEOUT_S).
GATEWAY_SHUTDOWN_TIMEOUT_S = 2
_SHUTDOWN_CLOSE_CODE = 1001
_SHUTDOWN_CLOSE_REASON = "Server restarting"
_SHUTDOWN_CLOSE_TIMEOUT_S = 2
_SHUTTING_DOWN_KEY: web.AppKey[asyncio.Event] = web.AppKey(
    "shutting_down", asyncio.Event
)

_LOCATION_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
_HOSTNAME_RE = re.compile(
    r"^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.:-]{0,126}[A-Za-z0-9])?$")
_MODEL_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$")
# Ordinary ASCII whitespace trimmed by config/CLI parsers. Plain str.strip()
# also strips ASCII control separators (\x0b, \x0c, \x1c-\x1f) and non-ASCII
# whitespace (\u00a0, etc.), which would otherwise bypass validation.
_ASCII_WHITESPACE = " \t\r\n"

SESSION_MANAGER = session_management.SessionManager()
# Tasks ending replaced sessions; the event loop only keeps weak references.
_ENDING_SESSIONS: set[asyncio.Task] = set()

# Flags
PROJECT_ID = flags.DEFINE_string(
    "project_id",
    None,
    "Google Cloud project for Live API sessions. Defaults to $GOOGLE_CLOUD_PROJECT, "
    f"then {DEFAULT_PROJECT_ID}.",
)
COMMON_BAG_WS_PORT = flags.DEFINE_integer(
    "common_bag_ws_port",
    8765,
    "Local WebSocket port for the Beyond common BAG Stubby gateway.",
    lower_bound=1,
    upper_bound=65535,
)
ALLOWED_HOST_SUFFIXES = flags.DEFINE_list(
    "allowed_host_suffixes",
    [".googleapis.com"],
    "Upstream hosts the proxy may connect to. The proxy sends its access token "
    "to these hosts, so keep this list tight. Each entry is a domain that "
    "matches itself and its subdomains (example.com and .example.com both "
    "match live.example.com, not evilexample.com).",
)
ALLOWED_HOSTS = flags.DEFINE_list(
    "allowed_hosts",
    [],
    "Extra host names browsers may use to reach this server, e.g. a custom "
    "domain or the public host of a proxy that rewrites Host. Always allowed: "
    "localhost, IP addresses, this machine's names, and *.run.app on Cloud Run. "
    "'*' allows any Host header, which disables DNS-rebinding protection; "
    "pages on other origins still need their host listed by name. A port in "
    "an entry admits only pages on that port.",
)
FR_SIMULATOR_MODEL = flags.DEFINE_string(
    "fr_simulator_model",
    "gemini-3-flash-preview",
    "Model that simulates function responses. The Live model waits for each "
    "response, so a fast model keeps the conversation moving.",
)
FR_SIMULATOR_THINKING = flags.DEFINE_string(
    "fr_simulator_thinking_level",
    "low",
    "Thinking level for the function-response simulator (Gemini 3 models). "
    "Empty uses the model's default. 'low' answers in ~1 s instead of ~6 s.",
)
WS_HEARTBEAT_S = flags.DEFINE_float(
    "ws_heartbeat_s",
    20,
    "Seconds between WebSocket pings on both legs of a session, browser and "
    "upstream. Keeps quiet sessions (mic muted, text only) from being dropped "
    "by proxies and load balancers that close idle connections, and detects "
    "dead peers: the session ends if the browser doesn't answer a ping within "
    "half this time, or upstream within this time. The browser also gets a "
    "small message every half interval, so the page can tell a dead connection "
    "from a quiet one. 0 disables both.",
    lower_bound=0,
)
MAX_SESSIONS = flags.DEFINE_integer(
    "max_sessions",
    0,
    "Most sessions the server holds at once, counting ones whose WebSocket "
    "hasn't opened yet. Further /api/control requests get 503 until a browser "
    "disconnects (its upstream connection may take up to 10 s more to close). "
    "Bounds the upstream connections and memory one instance can be made to "
    "use. 0 means no limit.",
    lower_bound=0,
)
IDLE_TIMEOUT_S = flags.DEFINE_integer(
    "idle_timeout_s",
    900,
    "Seconds without conversation or user input (typing, clicks, speech the "
    "model answers) after which the browser ends a session, so an abandoned "
    "tab doesn't hold its upstream connection and --max_sessions slot. The "
    "frontend enforces it, since the proxy can't tell: WebRTC media bypasses "
    "it, and avatar video and an open microphone stream while nobody is "
    "there. 0 disables.",
    lower_bound=0,
)
HOST = flags.DEFINE_string(
    "host",
    None,
    "Address to listen on. Defaults to every interface on Cloud Run ($K_SERVICE "
    "set) and to 127.0.0.1 elsewhere: the server has no login and starts "
    "sessions on its own credentials, so other machines on the network "
    "shouldn't reach it unless you say so. Use 0.0.0.0 (or :: for IPv6 too) "
    "to accept them, e.g. inside a Docker container.",
)
DEBUG = flags.DEFINE_bool(
    "debug", False, "Log at debug level, including a preview of every proxied message."
)


def _parse_project_id(value: str | None, source: str = "--project_id") -> str | None:
    """Strips and validates a project ID, returning None if unset or blank."""
    if value is None:
        return None
    stripped = value.strip(_ASCII_WHITESPACE)
    if not stripped:
        return None
    if not _PROJECT_ID_RE.fullmatch(stripped) or ".." in stripped:
        raise ValueError(
            f"invalid {source} {value!r}; expected a Google Cloud project ID or "
            "number without whitespace or path separators"
        )
    return stripped


def _validate_project_id(value: str | None) -> bool:
    try:
        _parse_project_id(value, source="--project_id")
    except ValueError as e:
        raise flags.ValidationError(str(e)) from e
    return True


flags.register_validator(PROJECT_ID, _validate_project_id)


def project_id() -> str:
    for candidate, source in (
        (PROJECT_ID.value, "--project_id"),
        (os.environ.get("GOOGLE_CLOUD_PROJECT"), "GOOGLE_CLOUD_PROJECT"),
    ):
        parsed = _parse_project_id(candidate, source=source)
        if parsed is not None:
            return parsed
    return DEFAULT_PROJECT_ID


def _allowed_suffix_domain(entry: str) -> str:
    """One --allowed_host_suffixes entry as a bare ASCII domain; "" for blank or invalid."""
    stripped = entry.strip(_ASCII_WHITESPACE)
    if not stripped or not stripped.isascii() or _has_control_or_space(stripped):
        return ""
    return stripped.lower().removeprefix(".").removesuffix(".")


def _is_in_domain(host: str, domain: str) -> bool:
    # A plain endswith would let "googleapis.com" match "evilgoogleapis.com",
    # a host anyone can register, and hand it the access token.
    return bool(domain) and (host == domain or host.endswith("." + domain))


def _validate_allowed_host_suffixes(entries: list[str]) -> bool:
    for entry in entries:
        if not entry.strip(_ASCII_WHITESPACE):
            continue
        domain = _allowed_suffix_domain(entry)
        if not _HOSTNAME_RE.fullmatch(domain):
            raise flags.ValidationError(
                f"invalid entry {entry!r}; expected a domain with at least two "
                "labels, e.g. .googleapis.com"
            )
    return True


# Checked when flags are parsed, so a typo stops the server at startup.
flags.register_validator(ALLOWED_HOST_SUFFIXES, _validate_allowed_host_suffixes)


def _validate_host(value: str | None) -> bool:
    if value is None:
        return True
    if value.isascii():
        try:
            ipaddress.ip_address(value)
            return True
        except ValueError:
            pass
        # A single label ("localhost", this machine's name) is fine here.
        if re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?", value) or (
            _HOSTNAME_RE.fullmatch(value.lower())
        ):
            return True
    raise flags.ValidationError(
        f"invalid address {value!r}; expected an IP address or host name "
        "without a port, e.g. 0.0.0.0 (set the port with $PORT)"
    )


flags.register_validator(HOST, _validate_host)


def _validate_ws_heartbeat_s(value: float) -> bool:
    if not math.isfinite(value):
        raise flags.ValidationError(
            f"invalid heartbeat interval {value!r}; expected a finite number >= 0"
        )
    return True


flags.register_validator(WS_HEARTBEAT_S, _validate_ws_heartbeat_s)


def _parse_fr_simulator_model(value: str) -> str:
    """Strips and validates the function-response simulator model name."""
    model = value.strip(_ASCII_WHITESPACE)
    if (
        not model
        or ".." in model
        or not all(_MODEL_SEGMENT_RE.fullmatch(part) for part in model.split("/"))
    ):
        raise ValueError(
            f"invalid simulator model {value!r}; expected a non-empty Gemini "
            "model name or resource path, e.g. gemini-3-flash-preview"
        )
    return model


def _validate_fr_simulator_model(value: str) -> bool:
    try:
        _parse_fr_simulator_model(value)
    except ValueError as e:
        raise flags.ValidationError(str(e)) from e
    return True


flags.register_validator(FR_SIMULATOR_MODEL, _validate_fr_simulator_model)


_THINKING_LEVELS = {level.value.upper(): level for level in genai.types.ThinkingLevel}


def _parse_thinking_level(value: str) -> genai.types.ThinkingLevel | None:
    """Returns the ThinkingLevel enum member for a flag value, or None if empty."""
    normalized = value.strip(_ASCII_WHITESPACE)
    if not normalized:
        return None
    level = _THINKING_LEVELS.get(normalized.upper()) if normalized.isascii() else None
    if level is None:
        valid = ", ".join(m.value.lower() for m in genai.types.ThinkingLevel)
        raise ValueError(
            f"invalid thinking level {value!r}; expected empty or one of: {valid}"
        )
    return level


def _validate_fr_simulator_thinking(value: str) -> bool:
    try:
        _parse_thinking_level(value)
    except ValueError as e:
        raise flags.ValidationError(str(e)) from e
    return True


flags.register_validator(FR_SIMULATOR_THINKING, _validate_fr_simulator_thinking)


def listen_host() -> str | None:
    """The address to bind; None means every interface (IPv4 and IPv6)."""
    if HOST.value is not None:
        return HOST.value
    return None if os.environ.get("K_SERVICE") else "127.0.0.1"


def listen_port() -> int:
    """The TCP port to bind from $PORT (default 8080; 0 lets the OS pick)."""
    raw = os.environ.get("PORT")
    if raw is None:
        return DEFAULT_PORT
    stripped = raw.strip(_ASCII_WHITESPACE)
    if not stripped.isascii() or not stripped.isdigit():
        raise ValueError(
            f"invalid PORT {raw!r}; expected an integer between 0 and 65535"
        )
    port = int(stripped)
    if not (0 <= port <= 65535):
        raise ValueError(
            f"invalid PORT {raw!r}; expected an integer between 0 and 65535"
        )
    return port


def resolve_ws_host(endpoint: Any, location: Any) -> str:
    """Maps the frontend's endpoint and location to the upstream WebSocket host.

    Raises:
      ValueError: the result would be a host outside --allowed_host_suffixes.
        Without this check, anyone who can reach the server could have it send
        its access token to a host of their choosing.
    """
    if not isinstance(endpoint, str):
        raise ValueError("Missing endpoint")
    normalized_endpoint = endpoint.strip(_ASCII_WHITESPACE)
    if not normalized_endpoint:
        raise ValueError("Missing endpoint")
    if not normalized_endpoint.isascii():
        raise ValueError(
            f"{normalized_endpoint!r} is not an allowed Live API host "
            "(see --allowed_host_suffixes)"
        )
    endpoint = normalized_endpoint.lower()
    if endpoint in COMMON_BAG_ENVIRONMENTS:
        return endpoint
    if not isinstance(location, str):
        raise ValueError(f"Invalid location: {location!r}")
    normalized_location = location.strip(_ASCII_WHITESPACE)
    if not normalized_location.isascii() or not _LOCATION_RE.fullmatch(
        normalized_location.lower()
    ):
        raise ValueError(f"Invalid location: {location!r}")
    location = normalized_location.lower()

    if ".rep." in endpoint or endpoint.startswith("global-"):
        ws_host = endpoint
    elif endpoint in VERTEX_HOSTS and location in ("us", "eu"):
        prefix, rest = endpoint.split("aiplatform.", 1)
        ws_host = f"{prefix}aiplatform.{location}.rep.{rest}"
    elif endpoint in VERTEX_HOSTS and location == "global":
        ws_host = endpoint
    else:
        ws_host = f"{location}-{endpoint}"

    if not _HOSTNAME_RE.fullmatch(ws_host) or not any(
        _is_in_domain(ws_host, _allowed_suffix_domain(suffix))
        for suffix in ALLOWED_HOST_SUFFIXES.value
    ):
        raise ValueError(
            f"{ws_host!r} is not an allowed Live API host (see --allowed_host_suffixes)"
        )
    return ws_host


def upstream_url(ws_host: str) -> str:
    if ws_host in COMMON_BAG_ENVIRONMENTS:
        return f"ws://127.0.0.1:{COMMON_BAG_WS_PORT.value}/{ws_host}"
    return SERVICE_URL.format(host=ws_host)


def _json_error(message: str, status: int) -> web.Response:
    return web.json_response({"error": message}, status=status)


def _bad_json_response(request: web.Request) -> web.Response:
    response = _json_error("Request body must be a JSON object", 400)
    # A failed Content-Encoding decompression or mid-body client abort leaves
    # the payload errored and not at EOF; closing the connection and marking EOF
    # keeps aiohttp's post-handler drain from re-reading the broken stream and
    # logging an ERROR traceback.
    if request.content.exception() is not None:
        request.content.feed_eof()
        response.force_close()
    return response


async def _read_json_object(request: web.Request) -> dict[str, Any] | None:
    # ValueError covers invalid JSON, invalid UTF-8 and integers over Python's
    # digit limit; RecursionError deep nesting; LookupError an unknown charset;
    # RequestPayloadError corrupt Content-Encoding (e.g. gzip) bodies;
    # ConnectionError a client aborting mid-body before the request completes.
    try:
        body = await request.json()
    except (
        ValueError,
        RecursionError,
        LookupError,
        web.RequestPayloadError,
        ConnectionError,
    ):
        return None
    return body if isinstance(body, dict) else None


def _is_valid_session_id(session_id: Any) -> TypeGuard[str]:
    # fullmatch: with match, "$" also matches before a trailing newline.
    return isinstance(session_id, str) and bool(_SESSION_ID_RE.fullmatch(session_id))


# --- ADAPTER CLASS ---


# The page asks for a heartbeat now, to see if its connection still works
# (checkConnection() in gemini-live-api.js).
_PING_MESSAGE = '{"ping":{}}'


class AiohttpToWebsocketsAdapter:
    """Gives an aiohttp WebSocketResponse the send/recv interface of a websockets connection."""

    def __init__(self, aio_ws: web.WebSocketResponse, request_path="/ws"):
        self.aio_ws = aio_ws
        self._path = request_path
        self.received_any = False
        self.pinged = asyncio.Event()

    async def send(self, data):
        if isinstance(data, bytes):
            await self.aio_ws.send_bytes(data)
        else:
            await self.aio_ws.send_str(data)

    async def recv(self):
        msg = await self.aio_ws.receive()
        while msg.type == web.WSMsgType.TEXT and msg.data == _PING_MESSAGE:
            self.pinged.set()  # Not for the Live API.
            msg = await self.aio_ws.receive()
        if msg.type in (web.WSMsgType.TEXT, web.WSMsgType.BINARY):
            self.received_any = True
            return msg.data
        # CLOSE, CLOSING, CLOSED or ERROR: the browser side is gone.
        raise websockets.exceptions.ConnectionClosed(None, None)

    async def close(self, code=1000, reason=""):
        if not self.aio_ws.prepared:
            return
        safe_reason = websocket_handler.truncate_close_reason(reason)
        await self.aio_ws.close(code=code, message=safe_reason.encode("utf-8"))

    @property
    def path(self):
        return self._path


# --- HANDLERS ---


def _is_shutting_down(app: web.Application) -> bool:
    event = app.get(_SHUTTING_DOWN_KEY)
    return event is not None and event.is_set()


async def _discard_pending_on_shutdown(
    session_id: str, record: session_management.SessionBaseModel
) -> None:
    if (
        await SESSION_MANAGER.delete_if_pending(
            session_id, record, reason="was pending at shutdown"
        )
        and record.expiry_task is not None
    ):
        await asyncio.gather(record.expiry_task, return_exceptions=True)


def _browser_heartbeat_s() -> float:
    """Seconds between the messages sent to show the browser we're there; 0 for none."""
    return WS_HEARTBEAT_S.value / 2


async def _send_heartbeats(
    client: AiohttpToWebsocketsAdapter,
    interval_s: float,
    check_upstream: Callable[[], Coroutine[Any, Any, None]],
) -> None:
    """Sends the browser a small message every interval_s, or sooner if it asks.

    Page scripts can't see WebSocket pings, so without these a connection that
    died without a close (a VPN or Wi-Fi loss) looks like a quiet session. Nor
    can they see how far an upload is, so these say while the setup message, the
    first one the page sends, hasn't arrived in full. When the page asks, the
    other half of its connection, to the Live API, is checked as well.
    """
    checks = set()
    while True:
        try:
            await asyncio.wait_for(client.pinged.wait(), interval_s)
        except TimeoutError:
            pass
        if client.pinged.is_set():
            # A task, so that the browser gets its answer at once.
            check = asyncio.create_task(check_upstream())
            checks.add(check)
            check.add_done_callback(checks.discard)
        client.pinged.clear()
        try:
            await client.send(
                '{"heartbeat": {}}'
                if client.received_any
                else '{"heartbeat": {"awaiting_setup": true}}'
            )
        except ConnectionError:
            return


async def aiohttp_websocket_handler(request: web.Request) -> web.StreamResponse:
    """Bridges a browser WebSocket to the upstream Live API session."""
    if _is_shutting_down(request.app):
        return web.Response(text="Server is shutting down", status=503)

    session_id = request.query.get("session_id")
    if not _is_valid_session_id(session_id):
        return web.Response(text="Missing or invalid session_id", status=400)

    session_handler = await SESSION_MANAGER.search_item(session_id)
    if _is_shutting_down(request.app):
        return web.Response(text="Server is shutting down", status=503)
    if not session_handler:
        return web.Response(text="No config record for session", status=404)
    if session_handler.websocket_handler:
        return web.Response(text="Session already has a WebSocket", status=409)

    heartbeat_s = WS_HEARTBEAT_S.value or None
    # aiohttp pings every heartbeat_s and closes the connection if the pong
    # takes longer than heartbeat_s / 2.
    ws = web.WebSocketResponse(
        max_msg_size=MAX_CLIENT_MESSAGE_BYTES, heartbeat=heartbeat_s
    )
    # Refused before the claim: a plain GET (a link preview, a curl) would fail
    # in ws.prepare, and that cleanup ends the browser's pending session.
    if not ws.can_prepare(request).ok:
        logging.warning(
            "Session %s: /ws request without a WebSocket upgrade; a proxy in front of "
            "the server has to forward the Upgrade and Connection headers",
            session_id,
        )
        return web.Response(text="Expected a WebSocket upgrade request", status=400)
    client = AiohttpToWebsocketsAdapter(ws, request_path=request.path_qs)
    wb_handler = websocket_handler.WebsocketHandler(
        upstream_url(session_handler.ws_host),
        session_id,
        client,
        debug_mode=DEBUG.value,
        keepalive_s=heartbeat_s,
        # Frees the slot under --max_sessions without waiting for the upstream
        # close, so a resume's new session isn't refused meanwhile.
        on_client_closed=functools.partial(
            SESSION_MANAGER.release, session_id, session_handler
        ),
    )
    # Claimed before the first await (ws.prepare), so a second /ws for this
    # session gets 409 instead of a second upstream connection.
    if not await SESSION_MANAGER.claim_websocket(
        session_id, session_handler, wb_handler
    ):
        if _is_shutting_down(request.app):
            return web.Response(text="Server is shutting down", status=503)
        return web.Response(text="Session already has a WebSocket", status=409)
    if _is_shutting_down(request.app):
        await SESSION_MANAGER.delete_item(session_id, session_handler)
        return web.Response(text="Server is shutting down", status=503)
    try:
        await ws.prepare(request)
    except BaseException:
        await SESSION_MANAGER.delete_item(session_id, session_handler)
        raise

    if _is_shutting_down(request.app):
        await SESSION_MANAGER.delete_item(session_id, session_handler)
        if not ws.closed:
            try:
                await asyncio.wait_for(
                    ws.close(
                        code=_SHUTDOWN_CLOSE_CODE,
                        message=_SHUTDOWN_CLOSE_REASON.encode("utf-8"),
                    ),
                    timeout=_SHUTDOWN_CLOSE_TIMEOUT_S,
                )
            except TimeoutError:
                logging.warning(
                    "Session %s didn't acknowledge the shutdown close in time",
                    session_id,
                )
        return ws

    heartbeats = (
        asyncio.create_task(
            _send_heartbeats(client, _browser_heartbeat_s(), wb_handler.check_upstream)
        )
        if heartbeat_s
        else None
    )
    try:
        await wb_handler.start_websocket()
        close_code, close_reason = wb_handler.client_close_frame()
    except Exception as e:
        logging.exception("Error in bridged websocket handler")
        close_code = 1011
        # Logged above; its text can name internal hosts or files.
        close_reason = f"Proxy error: {type(e).__name__}"
    finally:
        if heartbeats:
            heartbeats.cancel()
        logging.info("WebSocket connection cleanup for session %s", session_id)
        # Always clean up the session to prevent memory leaks, however the
        # connection ended.
        await SESSION_MANAGER.delete_item(session_id, session_handler)

    # Relay how upstream ended the session (e.g. a quota or permission error),
    # which the frontend shows to the user.
    if not ws.closed:
        safe_reason = websocket_handler.truncate_close_reason(close_reason)
        await ws.close(code=close_code, message=safe_reason.encode("utf-8"))
    return ws


async def handle_fr_post_request(request: web.Request):
    """Simulates function responses with a Gemini chat, one per session.

    Objectives:
      fc_definition: stores the session's function declarations. No model
        call, so connecting doesn't wait on the simulator.
      fr_generate: asks the model for a plausible response to one call. The
        first request after each fc_definition also gives the model the stored
        declarations.
    """
    request_body = await _read_json_object(request)
    if request_body is None:
        return _bad_json_response(request)

    session_id = request_body.pop("session_id", None)
    if not _is_valid_session_id(session_id):
        return _json_error("Missing or invalid session_id", 400)
    chat_session = await SESSION_MANAGER.search_item(session_id)
    if not chat_session:
        return _json_error("Unknown session", 404)

    query_object = request_body.pop("objective", None)
    query = json.dumps(request_body)
    logging.debug("Received %r query for Gemini: %s", query_object, query)
    if query_object == "fc_definition":
        try:
            async with asyncio.timeout(FR_SIMULATOR_TIMEOUT_S):
                async with chat_session.fr_lock:
                    if (
                        await SESSION_MANAGER.search_item(session_id)
                        is not chat_session
                    ):
                        return _json_error("Unknown session", 404)
                    chat_session.fc_definitions = query
                    chat_session.fc_definitions_sent = False
        except TimeoutError:
            logging.warning(
                "Timed out waiting to store function definitions within %s s (session %s)",
                FR_SIMULATOR_TIMEOUT_S,
                session_id,
            )
            return _json_error(
                f"Function response simulator didn't answer within {FR_SIMULATOR_TIMEOUT_S} s",
                504,
            )
        return web.json_response({"response": "Function definitions stored."})
    if query_object != "fr_generate":
        return _json_error(f"Unknown query objective type {query_object!r}", 400)

    # One request at a time per session (see SessionBaseModel.fr_lock). The
    # checks run inside the lock: the session may end while a request waits.
    # The deadline covers the wait too: the genai client has no timeout, so a
    # call that never returns would hold the lock, and every later call,
    # forever. Cancelling leaves the chat as it was; it records a turn only
    # once the reply arrives.
    try:
        async with asyncio.timeout(FR_SIMULATOR_TIMEOUT_S):
            async with chat_session.fr_lock:
                if await SESSION_MANAGER.search_item(session_id) is not chat_session:
                    return _json_error("Unknown session", 404)
                if not chat_session.fr_session:
                    return _json_error(
                        f"Function response simulator unavailable ({chat_session.fr_error or 'not initialized'}); see the server log",
                        503,
                    )
                current_content = []
                send_definitions = (
                    chat_session.fc_definitions and not chat_session.fc_definitions_sent
                )
                if send_definitions:
                    current_content += [
                        genai.types.Part(text="The definition of the functions are:"),
                        genai.types.Part(text=chat_session.fc_definitions),
                    ]
                current_content += [
                    genai.types.Part(
                        text="Now generate function response this function call."
                    ),
                    genai.types.Part(text=query),
                ]
                try:
                    response = await _send_simulator_message(
                        chat_session.fr_session, current_content, session_id
                    )
                except Exception as e:
                    logging.exception("Function response simulator request failed")
                    return _json_error(_simulator_error(e), 502)
                response_text = getattr(response, "text", None)
                if not isinstance(response_text, str) or not response_text.strip():
                    logging.warning(
                        "Function response simulator returned an empty response (session %s)",
                        session_id,
                    )
                    return _json_error(
                        "Function response simulator returned an empty response",
                        502,
                    )
                if send_definitions:
                    chat_session.fc_definitions_sent = True
    except TimeoutError:
        logging.warning(
            "Function response simulator gave no answer within %s s (session %s)",
            FR_SIMULATOR_TIMEOUT_S,
            session_id,
        )
        return _json_error(
            f"Function response simulator didn't answer within {FR_SIMULATOR_TIMEOUT_S} s",
            504,
        )
    logging.debug("Sending back frontend with response:\n%s", response_text)
    return web.json_response({"response": response_text})


async def handle_control_request(request: web.Request):
    """Creates the server-side record for a session before its WebSocket opens."""
    request_body = await _read_json_object(request)
    if request_body is None:
        return _bad_json_response(request)
    session_id = request_body.get("session_id")
    if not _is_valid_session_id(session_id):
        return _json_error("Missing or invalid session_id", 400)
    command = request_body.get("command")
    if command == "disconnect":
        # Sent by a browser that abandoned a session before opening its
        # WebSocket (e.g. Disconnect while connecting).
        removed = await SESSION_MANAGER.remove_pending(session_id)
        return web.json_response({"removed": removed})
    if command != "connect":
        return _json_error("Invalid command", 400)
    if _is_shutting_down(request.app):
        return _json_error("Server is shutting down", 503)

    location = request_body.get("location")
    endpoint = request_body.get("endpoint")
    try:
        ws_host = resolve_ws_host(endpoint, location)
    except ValueError as e:
        return _json_error(str(e), 400)

    already_connected, existing = await SESSION_MANAGER.reuse_pending(
        session_id, ws_host
    )
    if already_connected:
        return _json_error("Already running", 409)
    if existing:
        if _is_shutting_down(request.app):
            await _discard_pending_on_shutdown(session_id, existing)
            return _json_error("Server is shutting down", 503)
        # Keep the pending record (preserving any fc_definitions already
        # posted to it) with the updated ws_host and refresh its expiry window
        # without re-running simulator init.
        logging.info("Websocket host for session %s is set to: %s", session_id, ws_host)
        _arm_pending_expiry(session_id, existing)
        return _session_initialized_response()
    await _end_replaced_session(request_body.get("replaces"))
    # Before the simulator init: a rejected connect shouldn't build a chat.
    try:
        await SESSION_MANAGER.check_can_add(session_id, MAX_SESSIONS.value)
    except session_management.SessionAddError as e:
        return _add_refused_response(session_id, e)
    if _is_shutting_down(request.app):
        return _json_error("Server is shutting down", 503)

    fr_session, fr_error = None, ""
    try:
        fr_session = await asyncio.to_thread(initialize_gemini_chat_session)
    except Exception as err:
        # Only the type goes to the browser (see _simulator_error).
        fr_error = type(err).__name__
        logging.warning(
            "Skipping FR chat session init for endpoint %s: %s: %s",
            ws_host,
            fr_error,
            err,
        )
    if _is_shutting_down(request.app):
        return _json_error("Server is shutting down", 503)
    session_handler = session_management.SessionBaseModel(
        session_id=session_id, ws_host=ws_host, fr_session=fr_session, fr_error=fr_error
    )
    # Checked again after the await above: a retry or /ws may have arrived
    # meanwhile. Keep an existing pending record so a slow first connect
    # finishing after its retry cannot drop stored fc_definitions.
    try:
        record = await SESSION_MANAGER.add_unless_connected(
            session_id, session_handler, max_sessions=MAX_SESSIONS.value
        )
    except session_management.SessionAddError as e:
        await session_handler.del_session()
        return _add_refused_response(session_id, e)
    if record is None:
        await session_handler.del_session()
        return _json_error("Already running", 409)
    if _is_shutting_down(request.app):
        await _discard_pending_on_shutdown(session_id, record)
        if record is not session_handler:
            await session_handler.del_session()
        return _json_error("Server is shutting down", 503)
    logging.info("Websocket host for session %s is set to: %s", session_id, ws_host)
    _arm_pending_expiry(session_id, record)
    if record is not session_handler:
        await session_handler.del_session()
    return _session_initialized_response()


async def _end_replaced_session(session_id: object) -> None:
    """Ends the session a browser says it lost or is replacing (a resume).

    After a network change no close frame or reset arrives here, so the old
    session would hold its --max_sessions slot and upstream connection until a
    ping goes unanswered. After a GoAway the browser closes it, but this
    request can arrive before that close. The slot frees at once; closing
    upstream can take UPSTREAM_CLOSE_TIMEOUT_S, so that isn't waited for.

    A resume cut off before its /ws arrived leaves a pending record, which
    would hold the slot until it expires.
    """
    if not _is_valid_session_id(session_id):
        return
    record = await SESSION_MANAGER.take_connected(session_id)
    if record is None:
        await SESSION_MANAGER.remove_pending(session_id)
        return
    logging.info("Ending session %s: its browser is replacing it", session_id)
    task = asyncio.create_task(record.del_session())
    _ENDING_SESSIONS.add(task)
    task.add_done_callback(_ENDING_SESSIONS.discard)


async def _send_simulator_message(chat, content, session_id: str):
    """Sends one simulator turn; on HTTP 401 drops the rejected token and retries once.

    The genai client reuses one ChainCredentials instance across calls, so a
    revoked token would fail every simulator call until it expires. Dropping it
    from the shared cache forces ChainCredentials (and new Live API sessions)
    to fetch a fresh token on the retry; if the sources hand back the same
    token, the original 401 is raised instead of sending a duplicate request.
    """
    token_before = get_credentials.cached_token()
    try:
        with get_credentials.track_credentials_token() as used_token:
            return await chat.send_message(content)
    except genai_errors.APIError as e:
        if e.code != 401:
            raise
        # Prefer the token ChainCredentials actually refreshed or returned for
        # this call so a concurrent refresh after an empty or stale cache is
        # recognized as a newer replacement instead of being invalidated.
        rejected = used_token.token or token_before or get_credentials.cached_token()
        if rejected is not None:
            if get_credentials.invalidate(rejected):
                logging.warning(
                    "Simulator rejected the access token from %s (HTTP 401) for session %s; "
                    "dropped it from the cache",
                    rejected.source,
                    session_id,
                )
            elif (
                newer := get_credentials.cached_token()
            ) is not None and newer.token != rejected.token:
                logging.warning(
                    "Simulator rejected an earlier access token (HTTP 401) for session %s; "
                    "retrying with the newer cached token from %s",
                    session_id,
                    newer.source,
                )
                return await chat.send_message(content)
            else:
                logging.warning(
                    "Simulator returned HTTP 401 for session %s after its access token "
                    "was invalidated in flight; fetching a replacement",
                    session_id,
                )
        else:
            # token_before was None, send_message() did not use ChainCredentials,
            # and no token is cached now.
            logging.warning(
                "Simulator returned HTTP 401 for session %s after its access token "
                "was invalidated in flight; fetching a replacement",
                session_id,
            )
        try:
            replacement = await get_credentials.fetch_access_token()
        except Exception as fetch_err:
            logging.warning(
                "No other access token for simulator (session %s): %s",
                session_id,
                fetch_err,
            )
            raise e from None
        if rejected is not None and replacement.token == rejected.token:
            logging.warning(
                "Token sources returned the rejected token again for simulator (session %s)",
                session_id,
            )
            raise
        return await chat.send_message(content)


def _simulator_error(error: Exception) -> str:
    """The browser's text for a failed simulator call; the log has the rest.

    A Gemini API error keeps its HTTP code and status (e.g. 429
    RESOURCE_EXHAUSTED), omitting either part when missing or blank. Other
    errors, a failed token fetch among them, carry gcloud's output, file paths
    or internal hosts, so only their type is shown.
    """
    if isinstance(error, genai_errors.APIError):
        parts = []
        code = error.code
        if isinstance(code, int) and not isinstance(code, bool):
            if code:
                parts.append(str(code))
        elif isinstance(code, str):
            code = code.strip()
            if code:
                parts.append(code)
        status = error.status
        if isinstance(status, str):
            status = status.strip()
            if status:
                parts.append(status)
        if parts:
            return f"Function response simulator failed ({' '.join(parts)})"
    return f"Function response simulator failed ({type(error).__name__}); see the server log"


def _add_refused_response(
    session_id: str, error: session_management.SessionAddError
) -> web.Response:
    if not isinstance(error, session_management.SessionLimitError):
        # A disconnect arrived first; the browser no longer waits for this.
        logging.info("Refused session %s: %s", session_id, error)
        return _json_error(str(error), 409)
    logging.warning("Rejected session %s: %s", session_id, error)
    # The frontend retries 503s, which also covers a resume whose old
    # session hasn't been removed yet.
    response = _json_error(f"{error}; try again later", 503)
    response.headers["Retry-After"] = "1"
    return response


def _session_initialized_response() -> web.Response:
    return web.json_response(
        {
            "status": "Session initialized.",
            "project_id": project_id(),
            "idle_timeout_s": IDLE_TIMEOUT_S.value,
            "heartbeat_s": _browser_heartbeat_s(),
            # For a page loaded before frame_parts: it gets a frame_received
            # message per video frame.
            "acknowledges_frames": True,
            # The page may send a frame in parts; see _join_frame().
            "frame_parts": True,
        }
    )


def _arm_pending_expiry(
    session_id: str, session: session_management.SessionBaseModel
) -> None:
    """Starts or resets the pending-session expiry timer."""
    if session.expiry_task:
        session.expiry_task.cancel()
    session.expiry_task = asyncio.create_task(
        _remove_if_never_connected(session_id, session)
    )


async def _remove_if_never_connected(
    session_id: str, session: session_management.SessionBaseModel
) -> None:
    """Drops a session record whose WebSocket never arrived, so it can't leak."""
    await asyncio.sleep(PENDING_SESSION_TTL_S)
    if (
        session.websocket_handler is None
        and session.expiry_task is asyncio.current_task()
    ):
        await SESSION_MANAGER.delete_if_pending(session_id, session)


def _simulator_http_options() -> genai.types.HttpOptions | None:
    """Sends the simulator's calls through the proxy the token fetch uses.

    By itself the genai client ignores all_proxy and fails on an https_proxy
    without a scheme. The proxy's user and password go in a header: aiohttp
    repeats the proxy URL in its errors, which are logged.
    """
    proxy = websocket_handler.environment_proxy(
        FR_SIMULATOR_HOST, 443, ("https", "all")
    )
    if proxy is None:
        return None
    url = yarl.URL(proxy)
    request_args: dict[str, Any] = {"proxy": str(url.with_user(None))}
    if url.user or url.password:
        request_args["proxy_headers"] = {
            "Proxy-Authorization": encode_basic_auth(url.user or "", url.password or "")
        }
    return genai.types.HttpOptions(async_client_args=request_args)


class _GenaiClientCache:
    """Thread-safe lazy cache for the shared function-response genai.Client."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._client: genai.Client | None = None

    def __call__(self) -> genai.Client:
        client = self._client
        if client is not None:
            return client
        with self._lock:
            if self._client is None:
                self._client = genai.Client(
                    vertexai=True,
                    project=project_id(),
                    location=FR_SIMULATOR_LOCATION,
                    credentials=get_credentials.ChainCredentials(),
                    http_options=_simulator_http_options(),
                )
            return self._client

    def cache_clear(self) -> None:
        with self._lock:
            self._client = None


_genai_client = _GenaiClientCache()


def initialize_gemini_chat_session():
    logging.info("Initializing Gemini chat session with project %s...", project_id())
    model = _parse_fr_simulator_model(FR_SIMULATOR_MODEL.value)
    thinking_level = _parse_thinking_level(FR_SIMULATOR_THINKING.value)
    return _genai_client().aio.chats.create(
        model=model,
        config=genai.types.GenerateContentConfig(
            system_instruction=FR_SIMULATOR_PROMPT,
            response_mime_type="application/json",
            thinking_config=(
                genai.types.ThinkingConfig(thinking_level=thinking_level)
                if thinking_level is not None
                else None
            ),
        ),
    )


async def serve_index(request):
    return web.FileResponse(os.path.join(FRONTEND_DIR, "index.html"))


async def health_check(request):
    return web.Response(text="ok")


# The page loads nothing from other sites (Material Web and the fonts are in
# frontend/vendor) and runs only its own scripts, so an injected <script> or on*
# attribute can't run and read the user's session. Inline style attributes stay
# allowed: index.html and Material Web's templates use them. blob: and data:
# cover the avatar video (MediaSource) and its JPEG frames. Other sites may not
# frame the page: a framed page could trick the user into clicking Connect or
# allowing the microphone.
CONTENT_SECURITY_POLICY = "; ".join(
    [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "style-src-attr 'unsafe-inline'",
        "font-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'self'",
    ]
)


@web.middleware
async def revalidate_static_files(request: web.Request, handler):
    """Makes browsers revalidate the frontend so they never run stale JS after a deploy."""
    response = await handler(request)
    if request.path == "/" or request.path.startswith("/frontend/"):
        response.headers.setdefault("Cache-Control", "no-cache")
        response.headers.setdefault("Content-Security-Policy", CONTENT_SECURITY_POLICY)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


_machine_hostnames_task: asyncio.Task[frozenset[str]] | None = None


def _safe_gethostname() -> str:
    try:
        return _normalize_hostname(socket.gethostname())
    except OSError:
        return ""


def _safe_getfqdn() -> str:
    try:
        return _normalize_hostname(socket.getfqdn())
    except OSError:
        return ""


@functools.cache
def _machine_hostnames() -> frozenset[str]:
    return frozenset(
        name
        for name in (
            "localhost",
            _safe_gethostname(),
            _safe_getfqdn(),
        )
        if name
    )


def _on_machine_hostnames_done(task: asyncio.Task[frozenset[str]]) -> None:
    global _machine_hostnames_task
    if _machine_hostnames_task is task:
        _machine_hostnames_task = None
    if not task.cancelled():
        exc = task.exception()
        if exc is not None:
            logging.warning("Machine hostname lookup failed: %s", exc)


def _ensure_machine_hostnames_task() -> asyncio.Task[frozenset[str]]:
    """Starts one shared worker-thread lookup for _machine_hostnames()."""
    global _machine_hostnames_task
    loop = asyncio.get_running_loop()
    task = _machine_hostnames_task
    if task is None or task.done() or task.get_loop() is not loop:
        task = loop.create_task(asyncio.to_thread(_machine_hostnames))
        _machine_hostnames_task = task
        task.add_done_callback(_on_machine_hostnames_done)
    return task


async def _get_machine_hostnames() -> frozenset[str]:
    """Returns _machine_hostnames() without blocking the event loop."""
    if _machine_hostnames.cache_info().currsize:
        return _machine_hostnames()
    return await asyncio.shield(_ensure_machine_hostnames_task())


def _normalize_hostname(hostname: str | None) -> str:
    stripped = (hostname or "").strip(_ASCII_WHITESPACE)
    if not stripped or not stripped.isascii() or _has_control_or_space(stripped):
        return ""
    return stripped.lower().removesuffix(".")


def _has_valid_host_labels(hostname: str) -> bool:
    """Whether `hostname` has no empty, leading, or consecutive dot labels.

    Allows at most one trailing dot (FQDN form), rejecting ".", "..",
    ".example.com", "foo..bar", and "example.com..".
    """
    bare = hostname.removesuffix(".")
    return bool(bare) and all(bare.split("."))


def _validated_port(parts: urllib.parse.SplitResult) -> int | None:
    """Returns parts.port (1..65535) or None; raises ValueError otherwise."""
    if parts.netloc.endswith(":"):
        raise ValueError("empty port")
    port = parts.port  # Raises for a non-numeric or >65535 port.
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"port out of range 1-65535: {port}")
    return port


def _has_control_or_space(value: str) -> bool:
    """Whether `value` contains whitespace or ASCII control chars (0x00-0x1F, 0x7F)."""
    return any(c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in value)


def _allowed_host_entry(entry: str) -> tuple[str, int | None]:
    """One --allowed_hosts entry as (bare host name, port or None).

    The host is "" for a blank entry and "*" for any host.

    Raises:
      ValueError: the entry isn't an ASCII host name with an optional port.
    """
    entry = entry.strip(_ASCII_WHITESPACE)
    if entry in ("", "*"):
        return entry, None
    if not entry.isascii():
        raise ValueError("non-ASCII host name; use punycode")
    if "*" in entry:
        raise ValueError("wildcards are not supported; use '*' alone or a host name")
    if _has_control_or_space(entry):
        raise ValueError("not a host name")
    parts = urllib.parse.urlsplit("//" + entry)  # Raises for e.g. "[".
    port = _validated_port(parts)
    # A scheme or path ("https://demo.example") would otherwise parse to a
    # different host ("https") and silently allow nothing useful.
    if (
        parts.netloc != entry
        or "@" in entry
        or "\\" in entry
        or not parts.hostname
        or not _has_valid_host_labels(parts.hostname)
    ):
        raise ValueError("not a host name")
    return _normalize_hostname(parts.hostname), port


def _validate_allowed_hosts(entries: list[str]) -> bool:
    for entry in entries:
        try:
            _allowed_host_entry(entry)
        except ValueError as e:
            raise flags.ValidationError(
                f"invalid entry {entry!r} ({e}); expected a host name with an "
                "optional port, e.g. demo.example.com or demo.example.com:8443"
            ) from e
    return True


# Checked when flags are parsed, so a bad entry stops the server at startup
# instead of failing every guarded request.
flags.register_validator(ALLOWED_HOSTS, _validate_allowed_hosts)


def explicitly_allowed_hosts() -> frozenset[str]:
    """--allowed_hosts as bare host names for the Host check, without ports.

    Blank entries (a trailing comma leaves one) are dropped.
    """
    hosts = {_allowed_host_entry(entry)[0] for entry in ALLOWED_HOSTS.value}
    hosts.discard("")
    return frozenset(hosts)


_DEFAULT_PORTS = {"http": 80, "https": 443}


def _parse_origin(origin: str) -> tuple[str, str, int] | None:
    """Parses an HTTP(S) Origin header into (scheme, hostname, port), or None.

    Rejects non-ASCII, whitespace, ASCII control characters, non-HTTP(S)
    schemes, userinfo, backslashes, trailing empty ports, invalid ports,
    malformed dot-labels, and path/query/fragment components.
    """
    if not origin.isascii() or _has_control_or_space(origin):
        return None
    try:
        parts = urllib.parse.urlsplit(origin)
        explicit_port = _validated_port(parts)
    except ValueError:  # Unparsable (e.g. unclosed IPv6) or invalid/empty port.
        return None
    scheme = parts.scheme.lower()
    if (
        scheme not in _DEFAULT_PORTS
        or origin[len(scheme) :] != f"://{parts.netloc}"
        or "@" in parts.netloc
        or "\\" in parts.netloc
        or not parts.hostname
        or not _has_valid_host_labels(parts.hostname)
    ):
        return None
    port = explicit_port if explicit_port is not None else _DEFAULT_PORTS[scheme]
    return scheme, parts.hostname, port


def is_explicitly_allowed_origin(origin: str) -> bool:
    """Whether an --allowed_hosts entry names the page origin `origin`.

    An entry with a port admits only that port (an Origin without one has its
    scheme's default port), since another port on the same host is another
    origin, possibly another service. An entry without a port admits the host
    on any port. "*" admits nothing here: as an Origin wildcard it would let
    any website start sessions on the server's credentials.
    """
    parsed = _parse_origin(origin)
    if parsed is None:
        return False
    _, raw_host, origin_port = parsed
    origin_host = _normalize_hostname(raw_host)
    # "null" has no host, and a blank entry must not match it; "http://*"
    # must not match the "*" entry.
    if origin_host in ("", "*"):
        return False
    for entry in ALLOWED_HOSTS.value:
        host, port = _allowed_host_entry(entry)
        if host == origin_host and port in (None, origin_port):
            return True
    return False


def _check_allowed_host_fast(hostname: str) -> bool | None:
    """Checks rules that need no DNS lookup; returns None if FQDN is needed."""
    if not hostname or not all(hostname.split(".")):
        return False
    extra = explicitly_allowed_hosts()
    if "*" in extra or hostname in extra:
        return True
    if hostname == "localhost" or hostname.endswith(".localhost"):
        return True
    try:
        ipaddress.ip_address(hostname)
        return True  # DNS rebinding needs a domain name.
    except ValueError:
        pass
    if os.environ.get("K_SERVICE") and hostname.endswith(".run.app"):
        return True
    if hostname == _safe_gethostname():
        return True
    return None


async def _is_allowed_host(hostname: str | None) -> bool:
    """Whether browsers may reach this server under `hostname`.

    Checking Host defeats DNS rebinding: a page on evil.example whose DNS
    points at this server sends Host: evil.example, which isn't allowed.

    Resolves socket.getfqdn() in a worker thread when needed so a slow reverse
    DNS resolver cannot stall the event loop.
    """
    normalized = _normalize_hostname(hostname)
    fast = _check_allowed_host_fast(normalized)
    if fast is not None:
        return fast
    return normalized in await _get_machine_hostnames()


def _parse_host_header(raw_host: str) -> tuple[str, int | None]:
    """Extracts (hostname, port) from a Host header, rejecting malformed forms."""
    # Host names are ASCII on the wire (IDNs as punycode); aiohttp decodes
    # other bytes to surrogates, which the 403 reply can't encode.
    if not raw_host.isascii():
        raise ValueError("non-ASCII Host")
    if _has_control_or_space(raw_host):
        raise ValueError("malformed Host")
    parts = urllib.parse.urlsplit("//" + raw_host)  # Raises for e.g. "[".
    port = _validated_port(parts)
    if (
        parts.netloc != raw_host
        or "@" in raw_host
        or "\\" in raw_host
        or not parts.hostname
        or not _has_valid_host_labels(parts.hostname)
    ):
        raise ValueError("malformed Host")
    return parts.hostname, port


def _is_same_origin(host: str, host_port: int | None, origin: str) -> bool:
    """Whether `origin` names the same host and port as a validated Host header.

    Hostnames are compared case-insensitively (both are lowercased by
    `urlsplit`). An omitted port on either side matches the Origin scheme's
    default port (80 for http, 443 for https), so proxies that keep `:80` or
    `:443` in Host match browser Origins that omit them, while cross-port
    pairs such as `Host: localhost:443` with `Origin: http://localhost` fail.
    """
    parsed = _parse_origin(origin)
    if parsed is None:
        return False
    origin_scheme, origin_host, origin_port = parsed
    effective_host_port = (
        host_port if host_port is not None else _DEFAULT_PORTS[origin_scheme]
    )
    return origin_host == host and origin_port == effective_host_port


def _origin_refusal(origin: str) -> str:
    """The error for a page on a refused `origin`.

    Other sites' pages can't read it. The app's own page shows it: that one is
    refused when a proxy rewrites Host, as `gcloud run services proxy` does, so
    the error names the flag that admits it.
    """
    if _parse_origin(origin) is None:
        return "Cross-origin request rejected"
    address = urllib.parse.urlsplit(origin).netloc
    return (
        f"Pages from {origin} are not allowed; start the server with "
        f"--allowed_hosts={address}"
    )


@web.middleware
async def reject_cross_origin(request: web.Request, handler):
    """Rejects API and WebSocket requests that other websites' pages make.

    Without this, any page open in the user's browser could start sessions on
    the server's credentials and read the model's replies. Requests without an
    Origin header (scripts such as scripts/smoke_test.py) only need an allowed
    Host.
    """
    if request.method != "GET" or request.path == "/ws":
        # Read the Host header, not request.host: aiohttp takes that from an
        # absolute-form request target, or on HTTP/1.0 without Host from the
        # portless local socket IP, which would let Origin: http://127.0.0.1
        # match on any port.
        hosts = request.headers.getall("Host", ())
        if len(hosts) != 1:
            return web.Response(text="Invalid Host header", status=400)
        try:
            host, host_port = _parse_host_header(hosts[0])
        except ValueError:  # e.g. userinfo/path tricks, bad port, unclosed IPv6
            return web.Response(text="Invalid Host header", status=400)
        if not await _is_allowed_host(host):
            # %r: the path (percent-decoded) and headers come from the client,
            # and a newline or terminal escape in them could forge log lines.
            logging.warning(
                "Rejected %s %r for host %r", request.method, request.path, host
            )
            return _json_error(
                f"Host {host!r} is not allowed; start the server with --allowed_hosts={host}",
                403,
            )
        origins = request.headers.getall("Origin", ())
        if len(origins) > 1:
            logging.warning(
                "Rejected %s %r with multiple Origin headers %r",
                request.method,
                request.path,
                origins,
            )
            return _json_error("Cross-origin request rejected", 403)
        if origins:
            origin = origins[0]
            # Only a same-origin match or an explicit --allowed_hosts entry: the
            # defaults above (e.g. any IP address) are fine for Host but not
            # for the page making the request.
            if not _is_same_origin(
                host, host_port, origin
            ) and not is_explicitly_allowed_origin(origin):
                logging.warning(
                    "Rejected %s %r from origin %r",
                    request.method,
                    request.path,
                    origin,
                )
                return _json_error(_origin_refusal(origin), 403)
    return await handler(request)


async def close_sessions_on_shutdown(app: web.Application) -> None:
    """Ends open sessions with 1001 (going away) and drops pending ones.

    Otherwise aiohttp waits shutdown_timeout for open WebSockets and then
    drops them (browsers see 1006), and pending sessions' expiry tasks stay
    running until the loop closes.
    """
    shutting_down = app.get(_SHUTTING_DOWN_KEY)
    if shutting_down is not None:
        shutting_down.set()
    sessions = await SESSION_MANAGER.all_items()
    if sessions:
        logging.info("Closing %d session(s) for shutdown", len(sessions))
    pending_expiry_tasks: list[asyncio.Task[None]] = []
    websockets_to_close = []
    for session in sessions:
        if session.websocket_handler:
            websockets_to_close.append(session.websocket_handler.client_websocket)
            continue
        if await SESSION_MANAGER.delete_if_pending(
            session.session_id, session, reason="was pending at shutdown"
        ):
            if session.expiry_task is not None:
                pending_expiry_tasks.append(session.expiry_task)
        elif session.websocket_handler:
            # Claimed by /ws while we waited on SESSION_MANAGER._lock.
            websockets_to_close.append(session.websocket_handler.client_websocket)
    if pending_expiry_tasks:
        await asyncio.gather(*pending_expiry_tasks, return_exceptions=True)
    if not websockets_to_close:
        return
    closing = asyncio.gather(
        *(
            ws.close(code=_SHUTDOWN_CLOSE_CODE, reason=_SHUTDOWN_CLOSE_REASON)
            for ws in websockets_to_close
        ),
        return_exceptions=True,
    )
    # close() waits for each browser to acknowledge; don't let one that has
    # gone silent (asleep, offline) hold up the shutdown.
    try:
        await asyncio.wait_for(closing, timeout=_SHUTDOWN_CLOSE_TIMEOUT_S)
    except TimeoutError:
        logging.warning("Some sessions didn't acknowledge the close in time")


async def create_app():
    app = web.Application(middlewares=[reject_cross_origin, revalidate_static_files])
    app[_SHUTTING_DOWN_KEY] = asyncio.Event()
    app.on_shutdown.append(close_sessions_on_shutdown)

    # API and WS Routes
    app.router.add_post("/api/post_endpoint", handle_fr_post_request)
    app.router.add_post("/api/control", handle_control_request)
    app.router.add_get("/ws", aiohttp_websocket_handler)
    app.router.add_get("/healthz", health_check)

    # Static Files
    app.router.add_get("/", serve_index)
    app.router.add_static("/frontend/", path=FRONTEND_DIR, name="frontend")

    return app


async def _stop_gateway(proxy_proc: subprocess.Popen[Any]) -> None:
    """Stops the local gateway subprocess, escalating from SIGTERM to SIGKILL."""
    if proxy_proc.poll() is not None:
        return
    try:
        proxy_proc.terminate()
    except OSError:
        return
    try:
        await asyncio.to_thread(proxy_proc.wait, timeout=GATEWAY_SHUTDOWN_TIMEOUT_S)
        return
    except subprocess.TimeoutExpired:
        pass
    logging.warning(
        "Common BAG Stubby gateway didn't exit within %s s after SIGTERM; killing it",
        GATEWAY_SHUTDOWN_TIMEOUT_S,
    )
    try:
        proxy_proc.kill()
    except OSError:
        return
    try:
        await asyncio.to_thread(proxy_proc.wait, timeout=GATEWAY_SHUTDOWN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        logging.warning(
            "Common BAG Stubby gateway still running %s s after SIGKILL",
            GATEWAY_SHUTDOWN_TIMEOUT_S,
        )


async def main_async():
    logging.set_verbosity(logging.DEBUG if DEBUG.value else logging.INFO)
    port = listen_port()
    resolved_project = project_id()
    proxy_proc: subprocess.Popen[Any] | None = None
    runner = None
    warmup_hostnames = None
    prefetch = None
    stop = asyncio.Event()

    def on_signal():
        if stop.is_set():
            # A second Ctrl-C quits without waiting.
            if proxy_proc is not None and proxy_proc.poll() is None:
                try:
                    proxy_proc.kill()
                except OSError:
                    pass
            os._exit(1)
        stop.set()

    loop = asyncio.get_running_loop()
    registered_signals = []
    # Register signal handlers before spawning the gateway so a signal during
    # startup runs the finally block instead of orphaning the child. Everything
    # after the gateway starts is inside the try so a failed start (e.g. the
    # port is in use) also stops it.
    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, on_signal)
                registered_signals.append(sig)
            except NotImplementedError:  # Windows.
                signal.signal(sig, lambda *_: loop.call_soon_threadsafe(on_signal))

        if os.path.exists(COMMON_BAG_PROXY_PAR):
            logging.info(
                "Starting local Common BAG Stubby gateway (%s) on port %d...",
                COMMON_BAG_PROXY_PAR,
                COMMON_BAG_WS_PORT.value,
            )
            try:
                proxy_proc = subprocess.Popen(
                    [
                        COMMON_BAG_PROXY_PAR,
                        f"--port={COMMON_BAG_WS_PORT.value}",
                    ],
                    stdin=subprocess.DEVNULL,
                )
            except OSError as e:
                logging.warning(
                    "Could not start Common BAG Stubby gateway (%s): %s; "
                    "continuing without it",
                    COMMON_BAG_PROXY_PAR,
                    e,
                )

        app = await create_app()

        runner = web.AppRunner(app, shutdown_timeout=SHUTDOWN_TIMEOUT_S)
        await runner.setup()
        if not stop.is_set():
            host = listen_host()
            site = web.TCPSite(runner, host, port)
            await site.start()
            if not stop.is_set():
                logging.info(
                    "Serving on %s port %d; project %s; allowed upstream hosts: %s",
                    host or "all interfaces,",
                    port,
                    resolved_project,
                    ", ".join(ALLOWED_HOST_SUFFIXES.value),
                )
                # Warm the machine FQDN cache in a worker thread so a slow
                # reverse DNS resolver doesn't delay startup or block the event
                # loop on requests.
                if not _machine_hostnames.cache_info().currsize:
                    warmup_hostnames = _ensure_machine_hostnames_task()
                # Fetch a token now so the first session doesn't wait for it
                # (seconds when it comes from the gcloud fallback). Failures are
                # retried per session.
                prefetch = asyncio.create_task(
                    get_credentials.fetch_access_token(bounded=False)
                )
                prefetch.add_done_callback(
                    lambda task: (
                        task.cancelled()
                        or task.exception() is None
                        or logging.warning(
                            "Token prefetch failed: %s", task.exception()
                        )
                    )
                )
                await stop.wait()
        logging.info("Shutting down...")
    finally:
        try:
            try:
                if runner is not None:
                    await runner.cleanup()
            finally:
                for bg_task in (warmup_hostnames, prefetch):
                    if bg_task is not None and not bg_task.done():
                        bg_task.cancel()
                        try:
                            await bg_task
                        except (asyncio.CancelledError, Exception):
                            pass
                if proxy_proc is not None:
                    await _stop_gateway(proxy_proc)
        finally:
            for sig in registered_signals:
                loop.remove_signal_handler(sig)


def serve(argv) -> None:
    """Runs the server until SIGINT or SIGTERM, then exits the process."""
    if os.environ.get("K_SERVICE"):  # On Cloud Run.
        logging.get_absl_handler().setFormatter(cloud_logging.JsonFormatter())
    # absl hands over what isn't a flag: the second host of
    # "--allowed_hosts=a b", or the "false" of "--debug false", which turns
    # debug on. Blank ones (a quoted empty shell variable) lose nothing.
    for arg in argv[1:]:
        if arg:
            sys.exit(f"unexpected argument {arg!r}; write options as --name=value")
    try:
        listen_port()
        project_id()
    except ValueError as e:
        sys.exit(str(e))
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    loop.run_until_complete(main_async())
    # The server and the gateway are closed by now. A token fetch can still
    # be running in a worker thread (gcloud times out after 30 s), and threads
    # can't be cancelled: asyncio.run and interpreter exit would both wait for
    # it, past Cloud Run's 10 s between SIGTERM and SIGKILL.
    logging.flush()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)


if __name__ == "__main__":
    app.run(serve)
