"""Tests for scripts/smoke_test.py."""

import argparse
import asyncio
import contextlib
import io
import os
import socket
import sys
import unittest
from unittest import mock

import aiohttp
from aiohttp import test_utils, web

import main
import session_management
from test_main import ProductionTestServer

sys.path.insert(
    0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts")
)
import smoke_test  # noqa: E402


def _make_args(server: str, **overrides) -> argparse.Namespace:
    defaults = dict(
        server=server,
        environment="autopush-common",
        location="us-central1",
        model="gemini-3.8-live",
        modality="AUDIO",
        prompt="hi",
        timeout=5.0,
    )
    defaults.update(overrides)
    return argparse.Namespace(**defaults)


def _new_stats() -> dict:
    return {
        "text": [],
        "transcript": [],
        "audio_chunks": 0,
        "audio_bytes": 0,
        "video_chunks": 0,
        "video_bytes": 0,
    }


class SmokeTestHelpersTest(unittest.TestCase):
    def test_reads_server_messages_in_camel_and_snake_case(self):
        for message in [
            {
                "serverContent": {
                    "modelTurn": {
                        "parts": [
                            {"text": "hello"},
                            {"inlineData": {"mimeType": "audio/pcm", "data": "AAAA"}},
                            {
                                "inlineData": {
                                    "mimeType": "video/mp4",
                                    "data": "BBBBBBBB",
                                }
                            },
                        ]
                    },
                    "outputTranscription": {"text": "spoken"},
                    "turnComplete": True,
                }
            },
            {
                "server_content": {
                    "model_turn": {
                        "parts": [
                            {"text": "hello"},
                            {"inline_data": {"mime_type": "audio/pcm", "data": "AAAA"}},
                            {
                                "inline_data": {
                                    "mime_type": "video/mp4",
                                    "data": "BBBBBBBB",
                                }
                            },
                        ]
                    },
                    "output_transcription": {"text": "spoken"},
                    "turn_complete": True,
                }
            },
        ]:
            with self.subTest(message=message):
                stats = _new_stats()
                smoke_test.summarize(message, stats)
                self.assertEqual(
                    stats,
                    {
                        "text": ["hello"],
                        "transcript": ["spoken"],
                        "audio_chunks": 1,
                        "audio_bytes": 3,
                        "video_chunks": 1,
                        "video_bytes": 6,
                    },
                )
                self.assertTrue(smoke_test.is_turn_complete(message))

    def test_messages_without_content_change_nothing(self):
        for message in [
            {"usageMetadata": {}},
            {"serverContent": {}},
            {"serverContent": {"outputTranscription": {"finished": True}}},
        ]:
            with self.subTest(message=message):
                stats = _new_stats()
                smoke_test.summarize(message, stats)
                self.assertEqual(stats, _new_stats())
                self.assertFalse(smoke_test.is_turn_complete(message))

    def test_ws_url(self):
        for server, expected in [
            ("http://localhost:8080", "ws://localhost:8080/ws?session_id=s1"),
            ("HTTPS://example.com/app", "wss://example.com/app/ws?session_id=s1"),
            ("http://[::1]:8080", "ws://[::1]:8080/ws?session_id=s1"),
        ]:
            with self.subTest(server=server):
                self.assertEqual(smoke_test._ws_url(server, "s1"), expected)

        for bad in [
            "",
            "localhost:8080",
            "ws://localhost:8080",
            "http://",
            "http://[::1",
            "http://localhost:8080?x=1",
            "http://localhost:8080#frag",
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    smoke_test._ws_url(bad, "s1")


class FakeBackend:
    """Answers connect, then sends `replies` once the text turn arrives.

    `control` and `ws` replace the handler for connect and for /ws.
    """

    def __init__(self, *replies: dict, control=None, ws=None):
        self.replies = replies
        self.control = control
        self.ws = ws
        self.commands: list[dict] = []
        self.models: list[str] = []

    async def handle_control(self, request: web.Request) -> web.Response:
        body = await request.json()
        self.commands.append(body)
        if body["command"] == "connect" and self.control:
            return self.control()
        return web.json_response({"project_id": "test-proj"})

    async def handle_ws(self, request: web.Request) -> web.StreamResponse:
        if self.ws:
            return await self.ws(request)
        ws = web.WebSocketResponse()
        await self.open_session(ws, request)
        await ws.receive_str()
        for reply in self.replies:
            await ws.send_json(reply)
        async for _ in ws:
            pass
        return ws

    async def open_session(
        self, ws: web.WebSocketResponse, request: web.Request
    ) -> None:
        await ws.prepare(request)
        self.models.append((await ws.receive_json())["setup"]["model"])
        await ws.send_json({"setupComplete": {}})


TURN = {
    "serverContent": {
        "modelTurn": {"parts": [{"text": "hello"}]},
        "turnComplete": True,
    }
}


class SmokeTestRunTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Released at the end of the test, so that hanging handlers can finish.
        self.release = asyncio.Event()

    async def _start(self, backend: FakeBackend) -> str:
        app = web.Application()
        app.router.add_post("/api/control", backend.handle_control)
        app.router.add_get("/ws", backend.handle_ws)
        server = test_utils.TestServer(app)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        self.addCleanup(self.release.set)
        return str(server.make_url(""))

    async def _start_real_backend(self) -> str:
        main.SESSION_MANAGER = session_management.SessionManager()
        server = ProductionTestServer(await main.create_app())
        await server.start_server()
        self.addAsyncCleanup(server.close)
        return str(server.make_url(""))

    async def _run(self, server: str, **overrides) -> tuple[int, str]:
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = await asyncio.wait_for(
                smoke_test.run(_make_args(server, **overrides)), timeout=10
            )
        return rc, buf.getvalue()

    def _assert_released(self, backend: FakeBackend) -> None:
        self.assertEqual(
            [c["command"] for c in backend.commands], ["connect", "disconnect"]
        )
        self.assertEqual(
            backend.commands[0]["session_id"], backend.commands[1]["session_id"]
        )

    async def test_passes_and_names_the_model_as_each_environment_expects(self):
        vertex_model = (
            "projects/test-proj/locations/us-central1/publishers/google/models/"
            "gemini-3.8-live"
        )
        for environment, endpoint, model in [
            ("prod-us-rep", "aiplatform.us.rep.googleapis.com", vertex_model),
            ("my.googleapis.com", "my.googleapis.com", vertex_model),
            ("autopush-common", "autopush-common", "models/gemini-3.8-live"),
        ]:
            with self.subTest(environment=environment):
                backend = FakeBackend(TURN)
                rc, out = await self._run(
                    await self._start(backend), environment=environment
                )
                self.assertEqual(rc, 0, out)
                self.assertIn("text: hello\nPASS\n", out)
                self.assertEqual(backend.models, [model])
                self.assertEqual(len(backend.commands), 1)
                self.assertEqual(backend.commands[0]["endpoint"], endpoint)
                self.assertEqual(backend.commands[0]["location"], "us-central1")

    async def test_control_errors_are_printed(self):
        for reply, expected in [
            (
                lambda: web.Response(status=403, text="Host evil.com is not allowed"),
                "control: HTTP 403 Host evil.com is not allowed",
            ),
            (
                lambda: web.json_response({"error": "Server is busy"}, status=503),
                "control: HTTP 503 {'error': 'Server is busy'}",
            ),
            (
                lambda: web.Response(text="<html>Sign in</html>"),
                "control: HTTP 200 <html>Sign in</html>\n"
                "FAIL: /api/control did not return a JSON object",
            ),
        ]:
            with self.subTest(expected=expected):
                backend = FakeBackend(control=reply)
                rc, out = await self._run(await self._start(backend))
                self.assertEqual(rc, 1, out)
                self.assertIn(expected, out)

    async def test_real_backend_names_the_mistyped_flag(self):
        server = await self._start_real_backend()
        for overrides, expected in [
            ({"environment": "prdo"}, "prdo' is not an allowed Live API host"),
            (
                {"environment": "prod", "location": "us_central1"},
                "Invalid location: 'us_central1'",
            ),
        ]:
            with self.subTest(overrides=overrides):
                rc, out = await self._run(server, **overrides)
                self.assertEqual(rc, 1, out)
                self.assertIn("control: HTTP 400", out)
                self.assertIn(expected, out)

    async def test_real_backend_host_rejection_is_printed(self):
        with mock.patch.object(
            main, "_is_allowed_host", new=mock.AsyncMock(return_value=False)
        ):
            rc, out = await self._run(await self._start_real_backend())
        self.assertEqual(rc, 1, out)
        self.assertIn("control: HTTP 403", out)
        self.assertIn("is not allowed", out)

    async def test_bad_server_url_fails_without_a_request(self):
        rc, out = await self._run("localhost:8080")
        self.assertEqual(rc, 1, out)
        self.assertEqual(
            out,
            "FAIL: --server must be an http:// or https:// URL "
            "(got 'localhost:8080')\n",
        )

    async def test_unreachable_server_fails(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            unused_port = sock.getsockname()[1]
        rc, out = await self._run(f"http://127.0.0.1:{unused_port}")
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: /api/control failed: Cannot connect to host", out)

    async def test_timeout_covers_a_server_that_never_answers(self):
        async def blackhole(
            _reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ) -> None:
            await self.release.wait()
            writer.close()

        tcp_server = await asyncio.start_server(blackhole, "127.0.0.1", 0)
        self.addCleanup(tcp_server.close)
        self.addCleanup(self.release.set)
        port = tcp_server.sockets[0].getsockname()[1]
        rc, out = await self._run(f"http://127.0.0.1:{port}", timeout=0.3)
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: /api/control timed out after 0.3s", out)

    async def test_ws_connect_timeout_releases_the_pending_session(self):
        async def hang(_request: web.Request) -> web.Response:
            await self.release.wait()
            return web.Response(status=500)

        backend = FakeBackend(ws=hang)
        rc, out = await self._run(await self._start(backend), timeout=0.6)
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: /ws connect timed out after 0.6s", out)
        self._assert_released(backend)

    async def test_ws_connect_error_releases_the_pending_session(self):
        async def refuse(_request: web.Request) -> web.Response:
            return web.Response(status=500, text="upgrade failed")

        backend = FakeBackend(ws=refuse)
        rc, out = await self._run(await self._start(backend))
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: /ws connect failed: 500", out)
        self._assert_released(backend)

    async def test_binary_frame_fails(self):
        async def send_binary(request: web.Request) -> web.WebSocketResponse:
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.receive_str()
            await ws.send_bytes(b'{"setupComplete": {}}')
            async for _ in ws:
                pass
            return ws

        rc, out = await self._run(await self._start(FakeBackend(ws=send_binary)))
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: received a binary frame", out)

    async def test_close_before_setup_prints_the_reason(self):
        async def refuse_setup(request: web.Request) -> web.WebSocketResponse:
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.receive_str()
            await ws.close(code=1008, message=b"model not found")
            return ws

        rc, out = await self._run(await self._start(FakeBackend(ws=refuse_setup)))
        self.assertEqual(rc, 1, out)
        self.assertIn("close code: 1008 model not found", out)
        self.assertIn("FAIL: no setupComplete", out)

    async def test_connection_lost_while_sending_the_turn_fails(self):
        send_str = aiohttp.ClientWebSocketResponse.send_str

        async def fail_second_send(ws, data, *args, **kwargs):
            if "client_content" in data:
                raise aiohttp.ClientConnectionResetError(
                    "Cannot write to closing transport"
                )
            return await send_str(ws, data, *args, **kwargs)

        server = await self._start(FakeBackend(TURN))
        with mock.patch.object(
            aiohttp.ClientWebSocketResponse, "send_str", new=fail_second_send
        ):
            rc, out = await self._run(server)
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: /ws failed: Cannot write to closing transport", out)

    async def test_turn_timeout_prints_stats(self):
        backend = FakeBackend()  # No reply to the text turn.
        rc, out = await self._run(await self._start(backend), timeout=1.0)
        self.assertEqual(rc, 1, out)
        self.assertIn("timed out after 1.0s", out)
        self.assertIn("audio: 0 chunks / 0 B", out)
        self.assertIn("FAIL: no turnComplete", out)
        self.assertEqual([c["command"] for c in backend.commands], ["connect"])

    async def test_does_not_wait_long_for_the_server_to_close(self):
        async def never_close(request: web.Request) -> web.WebSocketResponse:
            ws = web.WebSocketResponse()
            await backend.open_session(ws, request)
            await ws.receive_str()
            await ws.send_json(TURN)
            await self.release.wait()  # Doesn't read the client's close frame.
            return ws

        backend = FakeBackend(ws=never_close)
        server = await self._start(backend)
        with mock.patch.object(smoke_test, "_DISCONNECT_TIMEOUT_S", 0.2):
            rc, out = await self._run(server, timeout=3.0)
        self.assertEqual(rc, 0, out)
        self.assertNotIn("timed out", out)


if __name__ == "__main__":
    unittest.main()
