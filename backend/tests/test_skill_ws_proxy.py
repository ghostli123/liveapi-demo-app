"""The example proxy that the gemini-live-webrtc skill tells people to copy."""

import os
import runpy
import unittest
from unittest import mock

import websockets

WS_PROXY = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    *("..", "..", ".agents", "skills", "gemini-live-webrtc", "examples", "ws_proxy.py"),
)


def load_proxy():
    with (
        mock.patch.dict(os.environ, {"HOST": "127.0.0.1", "PORT": "0"}),
        mock.patch("google.auth.default", return_value=(mock.Mock(), "project")),
    ):
        return runpy.run_path(WS_PROXY)


class CloseCodeTest(unittest.IsolatedAsyncioTestCase):
    async def close_seen_by_browser(self, end_session):
        """The browser's close code and reason after end_session(upstream)."""

        async def live_api(upstream):
            await upstream.recv()
            await end_session(upstream)

        handle = load_proxy()["_handle"]
        async with (
            websockets.serve(live_api, "127.0.0.1", 0) as server,
            websockets.serve(handle, "127.0.0.1", 0) as proxy,
        ):
            url = "ws://127.0.0.1:{}".format
            handle.__globals__["LIVE_API_URL"] = url(server.sockets[0].getsockname()[1])
            async with websockets.connect(
                url(proxy.sockets[0].getsockname()[1]), proxy=None
            ) as browser:
                await browser.send("setup")
                await browser.wait_closed()
                return browser.close_code, browser.close_reason

    async def test_passes_on_the_close_code_and_reason(self):
        self.assertEqual(
            await self.close_seen_by_browser(lambda ws: ws.close(1007, "bad field")),
            (1007, "bad field"),
        )

    async def test_reports_a_dropped_connection_as_an_error(self):
        async def drop(upstream):
            upstream.transport.abort()

        self.assertEqual(
            await self.close_seen_by_browser(drop),
            (1011, "The connection to the Live API was lost"),
        )


class OriginTest(unittest.IsolatedAsyncioTestCase):
    async def accepted(self, origins, env=None):
        """The given origins that the proxy, started with env, lets connect."""
        with mock.patch.dict(os.environ):
            os.environ.pop("ORIGINS", None)
            os.environ.update(env or {})
            proxy = load_proxy()

        async def handle(client):
            await client.wait_closed()

        servers = []
        serve = websockets.serve

        def spy(_handler, *args, **kwargs):
            servers.append(serve(handle, *args, **kwargs))
            raise InterruptedError  # main() would serve forever.

        with mock.patch("websockets.serve", spy), self.assertRaises(InterruptedError):
            await proxy["main"]()
        result = []
        async with servers[0] as server:
            port = server.sockets[0].getsockname()[1]
            for origin in origins:
                try:
                    async with websockets.connect(
                        f"ws://127.0.0.1:{port}", origin=origin, proxy=None
                    ):
                        result.append(origin)
                except websockets.InvalidStatus as e:
                    self.assertEqual(e.response.status_code, 403)
        return result

    async def test_only_localhost_pages_and_non_browsers_by_default(self):
        local = [
            None,
            "http://localhost",
            "http://localhost:8000",
            "http://127.0.0.1:5500",
            "http://[::1]:8000",
        ]
        others = [
            "https://evil.example",
            "http://localhost.evil.example",
            "http://evil.example:8080",
            "null",
        ]
        self.assertEqual(await self.accepted(local + others), local)

    async def test_origins_env_replaces_the_default(self):
        listed = ["https://a.example", "https://b.example:8443"]
        self.assertEqual(
            await self.accepted(
                [*listed, "http://localhost:8000", "https://b.example"],
                {"ORIGINS": ", ".join(listed)},
            ),
            listed,
        )


if __name__ == "__main__":
    unittest.main()
