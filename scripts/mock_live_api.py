"""A stand-in for the Live API, for running the app without credentials.

The backend connects to the common BAG environments (e.g. autopush-common)
over plain ws://127.0.0.1:--common_bag_ws_port without a token, so pointing
that port here runs full sessions locally:

    python scripts/mock_live_api.py --port=8765
    python backend/main.py --common_bag_ws_port=8765

The app's Environment menu lists the mock when the page is opened as
http://localhost:8080/?mock. browser_e2e.js uses it with --mock.

It speaks enough of BidiGenerateContent for the frontend:

- setup is answered with setupComplete. There is no rtcSetupComplete, so the
  WebRTC transport falls back to WebSocket media, and no avatar video: VIDEO
  sessions get audio only.
- Each text turn gets a reply of a short tone (audio/pcm;rate=24000) with an
  output transcript, then usage metadata and turnComplete. The reply repeats
  the turn and the conversation's earlier turns, so tests can tell whether
  resumption kept the conversation.
- With session_resumption in the setup, a sessionResumptionUpdate follows each
  turn; a later setup with that handle restores the conversation.
- A turn that names a declared function gets a few words and a toolCall for it.
  The reply follows the toolResponse, quoting it, in the same turn. A text turn
  that comes before the toolResponse of a BLOCKING function cancels the call:
  interrupted, toolCallCancellation and turnComplete, then the reply to the text.
- With the googleSearch tool, the reply to a turn that has the word "search" has
  groundingMetadata: a web page and a search query.
- Models named no-such-* are rejected with close code 1008, like an unknown
  model, and the response modality TEXT with 1007, as VIDEO is for the model
  that has no avatar.
- The turn "/goaway [seconds]" sends goAway, then closes with 1001 once the
  time is up; "/close <code> [reason]" closes with that code; "/drop [seconds]"
  drops the connection without a close, and new ones for that long, like a
  network that is down. "/block <reason>" ends the turn without a reply, with
  that turnCompleteReason. "/instructions" is answered with the session's system
  instruction, from the setup or the last context_update.
- A context_update replaces the system instruction, the tools, or both. Google
  Search works after one only if the setup declared it too.
- A function declaration with a field that the API doesn't have closes the
  session with 1007.
"""

import argparse
import asyncio
import base64
import itertools
import json
import logging
import math
import struct
import time
import uuid

import websockets

OUTPUT_RATE = 24000
AUDIO_MIME_TYPE = f"audio/pcm;rate={OUTPUT_RATE}"
# Each reply is this many 100 ms chunks of a 440 Hz tone.
REPLY_AUDIO_CHUNKS = 3
DEFAULT_GOAWAY_S = 1.0
# It answers with audio only.
AUDIO_ONLY_MODEL = "gemini-live-2.5-flash-native-audio"
# What a FunctionDeclaration can have (google/genai/types.py), in either case.
DECLARATION_FIELDS = frozenset(
    {
        "name",
        "description",
        "parameters",
        "parametersJsonSchema",
        "parameters_json_schema",
        "response",
        "responseJsonSchema",
        "response_json_schema",
        "behavior",
    }
)
UNKNOWN_FIELD_REASON = 'Invalid JSON payload received. Unknown name "{}"'
MAX_MESSAGE_BYTES = 64 * 1024 * 1024
# Close codes allowed in RFC 6455 close frames (excluding 1004-1006 and 1015).
VALID_STANDARD_CLOSE_CODES = frozenset(
    {1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014}
)
MAX_CLOSE_REASON_BYTES = 123


def _parse_seconds(args: list[str], default: float) -> float | None:
    """Returns a command's optional non-negative, finite [seconds], or None."""
    if not args:
        return default
    if len(args) > 1:
        return None
    try:
        seconds = float(args[0])
    except ValueError:
        return None
    return seconds if 0 <= seconds < math.inf else None


def _parse_close_args(args: list[str]) -> tuple[int, str] | None:
    """Returns (code, reason) for /close <code> [reason], or None if invalid."""
    if not args:
        return None
    try:
        code = int(args[0])
    except ValueError:
        return None
    if code not in VALID_STANDARD_CLOSE_CODES and not (3000 <= code < 5000):
        return None
    reason = args[1] if len(args) > 1 else ""
    if len(reason.encode("utf-8")) > MAX_CLOSE_REASON_BYTES:
        return None
    return code, reason


def tone_chunk(index: int, duration_s: float = 0.1, frequency: float = 440) -> str:
    """One chunk of a quiet sine tone as base64 16-bit little-endian PCM."""
    count = int(OUTPUT_RATE * duration_s)
    start = index * count
    samples = (
        int(3000 * math.sin(2 * math.pi * frequency * (start + i) / OUTPUT_RATE))
        for i in range(count)
    )
    return base64.b64encode(struct.pack(f"<{count}h", *samples)).decode()


def _field(obj: dict, camel: str, snake: str):
    """Reads a field the browser may send in either case, like the real API."""
    value = obj.get(camel)
    return obj.get(snake) if value is None else value


def declares_search(setup: dict) -> bool:
    return any("googleSearch" in tool for tool in setup.get("tools", []))


def declared_functions(setup: dict) -> dict[str, bool]:
    """The declared functions' names, and whether the model waits for each."""
    # The page only accepts declarations with a name; a googleSearch tool has none.
    return {
        declaration["name"]: declaration.get("behavior") == "BLOCKING"
        for tool in setup.get("tools", [])
        for declaration in _field(tool, "functionDeclarations", "function_declarations")
        or []
    }


def unknown_declaration_field(setup: dict) -> str | None:
    """A field of a declared function that the API's FunctionDeclaration lacks."""
    for tool in setup.get("tools", []):
        declarations = _field(tool, "functionDeclarations", "function_declarations")
        for declaration in declarations or []:
            for name in declaration:
                if name not in DECLARATION_FIELDS:
                    return name
    return None


def instruction_text(message: dict) -> str:
    """The system instruction in a setup or context_update, or "none"."""
    content = _field(message, "systemInstruction", "system_instruction") or {}
    return " ".join(part["text"] for part in content.get("parts", [])) or "none"


class MockLiveApi:
    """Serves mock Live API sessions; keeps state for resumption and tests."""

    def __init__(self):
        # Conversations by resumption handle: the user turns so far.
        self.conversations: dict[str, list[str]] = {}
        # Every setup received, for tests.
        self.setups: list[dict] = []
        self._call_ids = itertools.count(1)
        # Until this time.monotonic(), new connections are dropped (/drop).
        self.down_until = 0.0
        self.server = None
        self.port = None

    async def __aenter__(self):
        return await self.start()

    async def __aexit__(self, *exc_info):
        await self.stop()

    async def start(self, host: str = "127.0.0.1", port: int = 0):
        self.server = await websockets.serve(
            self.handler,
            host,
            port,
            max_size=MAX_MESSAGE_BYTES,
            process_request=self.drop_while_down,
        )
        self.port = next(iter(self.server.sockets)).getsockname()[1]
        return self

    async def stop(self):
        if self.server is None:
            return
        self.server.close()
        await self.server.wait_closed()

    def drop_while_down(self, connection, request) -> None:
        if time.monotonic() < self.down_until:
            connection.transport.abort()

    async def handler(self, connection) -> None:
        try:
            setup = json.loads(await connection.recv())["setup"]
            if not isinstance(setup, dict):
                raise TypeError("setup must be a JSON object")
        except (ValueError, KeyError, TypeError):
            await connection.close(1007, "The first message must be a setup message")
            return
        except websockets.exceptions.ConnectionClosed:
            return
        self.setups.append(setup)
        model = setup.get("model", "").rsplit("/", 1)[-1]
        if not model or model.startswith("no-such-"):
            await connection.close(1008, f"Publisher model `{model}` was not found")
            return
        config = _field(setup, "generationConfig", "generation_config") or {}
        modalities = _field(config, "responseModalities", "response_modalities")
        if "TEXT" in (modalities or []):
            # The Live API answers only with audio or video; text is its transcript.
            await connection.close(1007, "response_modalities doesn't accept TEXT")
            return
        if "VIDEO" in (modalities or []) and model == AUDIO_ONLY_MODEL:
            await connection.close(1007, f"{model} doesn't support VIDEO")
            return
        unknown = unknown_declaration_field(setup)
        if unknown:
            await connection.close(1007, UNKNOWN_FIELD_REASON.format(unknown))
            return
        session = MockSession(self, connection, setup)
        logging.info("Session started: model %s", model)
        try:
            await session.run()
        except websockets.exceptions.ConnectionClosed:
            pass
        logging.info("Session ended: %s", connection.close_code)

    def next_call_id(self) -> str:
        return f"call-{next(self._call_ids)}"


class MockSession:
    """One connection: answers text turns until the client goes away."""

    def __init__(self, api: MockLiveApi, connection, setup: dict):
        self.api = api
        self.connection = connection
        self.transcribe = (
            _field(setup, "outputAudioTranscription", "output_audio_transcription")
            is not None
        )
        self.instructions = instruction_text(setup)
        self.functions = declared_functions(setup)
        self.setup_has_search = self.can_search = declares_search(setup)
        resumption = _field(setup, "sessionResumption", "session_resumption")
        self.resumable = resumption is not None
        # An unknown handle starts a new conversation.
        handle = (resumption or {}).get("handle") or ""
        self.history = list(api.conversations.get(handle, []))
        self.pending_turn: str | None = None
        self.blocking_call: str | None = None  # The ID of the call it waits for.
        self.expiry: asyncio.Task | None = None

    async def send(self, message: dict) -> None:
        # The Live API sends its JSON in binary frames.
        await self.connection.send(json.dumps(message).encode())

    async def run(self) -> None:
        try:
            await self.send({"setupComplete": {}})
            async for raw in self.connection:
                try:
                    message = json.loads(raw)
                except ValueError:
                    await self.connection.close(1007, "Messages must be JSON objects")
                    return
                if not isinstance(message, dict):
                    await self.connection.close(1007, "Messages must be JSON objects")
                    return
                content = _field(message, "clientContent", "client_content")
                tool_response = _field(message, "toolResponse", "tool_response")
                update = _field(message, "contextUpdate", "context_update")
                if content:
                    await self.on_text_turn(content)
                elif tool_response and self.pending_turn is not None:
                    await self.on_tool_response(tool_response)
                elif update:
                    unknown = unknown_declaration_field(update.get("tools") or {})
                    if unknown:
                        reason = UNKNOWN_FIELD_REASON.format(unknown)
                        await self.connection.close(1007, reason)
                        return
                    self.on_context_update(update)
                # Realtime audio and video are accepted and ignored.
        finally:
            await self._cancel_expiry()

    def on_context_update(self, update: dict) -> None:
        # A field that isn't set keeps its value.
        if _field(update, "systemInstruction", "system_instruction") is not None:
            self.instructions = instruction_text(update)
        tools = update.get("tools")  # {"tools": [...]}: an empty list clears them.
        if tools is not None:
            self.functions = declared_functions(tools)
            self.can_search = self.setup_has_search and declares_search(tools)

    async def on_text_turn(self, content: dict) -> None:
        text = " ".join(
            part["text"] for turn in content["turns"] for part in turn["parts"]
        ).strip()
        if text.startswith("/"):
            await self.on_command(text)
            return
        if self.blocking_call:
            await self.cancel_call()
        called = next((name for name in self.functions if name in text), None)
        if called:
            self.pending_turn = text
            call_id = self.api.next_call_id()
            self.blocking_call = call_id if self.functions[called] else None
            await self.speak("Let me check.")
            await self.send(
                {
                    "toolCall": {
                        "functionCalls": [{"id": call_id, "name": called, "args": {}}]
                    }
                }
            )
            return
        await self.reply(text, self.describe(text))

    async def cancel_call(self) -> None:
        """Ends the turn that waits for a function, as new input does."""
        self.history.append(self.pending_turn or "")
        call_id, self.blocking_call, self.pending_turn = self.blocking_call, None, None
        await self.send({"serverContent": {"interrupted": True}})
        await self.send({"toolCallCancellation": {"ids": [call_id]}})
        await self.send({"serverContent": {"turnComplete": True}})

    async def on_tool_response(self, tool_response: dict) -> None:
        responses = _field(tool_response, "functionResponses", "function_responses")
        results = "; ".join(
            f"{r['name']} returned {json.dumps(r['response'])}" for r in responses or []
        )
        text, self.pending_turn = self.pending_turn or "", None
        self.blocking_call = None
        await self.reply(text, results)

    def describe(self, text: str) -> str:
        reply = f"You said: {text}"
        if self.history:
            reply += " Earlier you said: " + " | ".join(self.history)
        return reply

    async def speak(self, words: str) -> None:
        for index in range(REPLY_AUDIO_CHUNKS):
            inline = {"mimeType": AUDIO_MIME_TYPE, "data": tone_chunk(index)}
            await self.send(
                {"serverContent": {"modelTurn": {"parts": [{"inlineData": inline}]}}}
            )
        if self.transcribe:
            await self.send({"serverContent": {"outputTranscription": {"text": words}}})

    async def reply(self, user_text: str, reply_text: str) -> None:
        await self.speak(reply_text)
        if self.can_search and "search" in user_text.lower().split():
            await self.send(
                {
                    "serverContent": {
                        "groundingMetadata": {
                            "groundingChunks": [
                                {
                                    "web": {
                                        "uri": "https://example.com/found",
                                        "title": "example.com",
                                    }
                                }
                            ],
                            "webSearchQueries": [user_text],
                        }
                    }
                }
            )
        prompt_tokens, response_tokens = len(user_text.split()), len(reply_text.split())
        await self.send(
            {
                "usageMetadata": {
                    "promptTokenCount": prompt_tokens,
                    "responseTokenCount": response_tokens,
                    "totalTokenCount": prompt_tokens + response_tokens,
                }
            }
        )
        await self.send({"serverContent": {"turnComplete": True}})
        self.history.append(user_text)
        if self.resumable:
            handle = uuid.uuid4().hex
            self.api.conversations[handle] = list(self.history)
            await self.send(
                {"sessionResumptionUpdate": {"newHandle": handle, "resumable": True}}
            )

    async def _cancel_expiry(self) -> None:
        task = self.expiry
        self.expiry = None
        if task is None:
            return
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    async def close_after(self, seconds: float) -> None:
        try:
            await asyncio.sleep(seconds)
            await self.connection.close(1001, "Connection expired")
        except websockets.exceptions.ConnectionClosed:
            pass

    async def on_command(self, text: str) -> None:
        command, *args = text.split(maxsplit=2)
        if command == "/goaway":
            seconds = _parse_seconds(args, DEFAULT_GOAWAY_S)
            if seconds is None:
                await self.reply(
                    text,
                    "Invalid /goaway command: expected /goaway [non-negative seconds]",
                )
                return
            await self._cancel_expiry()
            await self.send({"goAway": {"timeLeft": f"{seconds:g}s"}})
            self.expiry = asyncio.create_task(self.close_after(seconds))
        elif command == "/close":
            parsed = _parse_close_args(args)
            if parsed is None:
                await self.reply(
                    text,
                    "Invalid /close command: expected /close <valid code> [reason <= 123 UTF-8 bytes]",
                )
                return
            code, reason = parsed
            await self._cancel_expiry()
            await self.connection.close(code, reason)
        elif command == "/drop":
            seconds = _parse_seconds(args, 0)
            if seconds is None:
                await self.reply(
                    text,
                    "Invalid /drop command: expected /drop [non-negative seconds]",
                )
                return
            await self._cancel_expiry()
            self.api.down_until = time.monotonic() + seconds
            self.connection.transport.abort()
        elif command == "/block" and args:
            content = {"turnComplete": True, "turnCompleteReason": args[0]}
            await self.send({"serverContent": content})
        elif command == "/instructions":
            await self.reply(text, f"System instructions: {self.instructions}")
        else:
            await self.reply(text, f"Unknown command: {command}")


async def main() -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument(
        "--port",
        type=int,
        default=8765,
        help="Port to listen on; give the backend the same --common_bag_ws_port.",
    )
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    api = await MockLiveApi().start(args.host, args.port)
    logging.info("Mock Live API listening on ws://%s:%d", args.host, api.port)
    await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
