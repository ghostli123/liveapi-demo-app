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


class OriginTest(unittest.IsolatedAsyncioTestCase):
    async def accepted(self, origins, env=None):
        """The given origins that the proxy, started with env, lets connect."""
        with (
            mock.patch.dict(os.environ, {"HOST": "127.0.0.1", "PORT": "0"}),
            mock.patch("google.auth.default", return_value=(mock.Mock(), "project")),
        ):
            os.environ.pop("ORIGINS", None)
            os.environ.update(env or {})
            proxy = runpy.run_path(WS_PROXY)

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
