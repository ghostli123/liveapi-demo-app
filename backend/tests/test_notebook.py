"""Runs feature/Live_API_Branded_Voice.ipynb against scripts/mock_live_api.py."""

import array
import ast
import base64
import contextlib
import inspect
import io
import json
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

REPO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
sys.path.insert(0, os.path.join(REPO, "scripts"))
import mock_live_api  # noqa: E402

NOTEBOOK = os.path.join(REPO, "feature", "Live_API_Branded_Voice.ipynb")


def code_cells():
    with open(NOTEBOOK, encoding="utf-8") as f:
        return [c for c in json.load(f)["cells"] if c["cell_type"] == "code"]


class NotebookTest(unittest.IsolatedAsyncioTestCase):
    def test_no_saved_outputs(self):
        # They have held an access token before.
        self.assertEqual([c["outputs"] for c in code_cells() if c["outputs"]], [])

    async def test_speaks_with_the_sample(self):
        api = await mock_live_api.MockLiveApi().start()
        self.addAsyncCleanup(api.stop)
        shown = []
        # Stand-ins for what Jupyter has and the backend doesn't need.
        display = types.SimpleNamespace(
            Audio=lambda samples, rate, autoplay: ("audio", len(samples), rate),
            Markdown=lambda text: text,
            display=shown.append,
        )
        numpy = types.SimpleNamespace(
            int16="h",
            frombuffer=lambda data, dtype: array.array(dtype, data),
            concatenate=lambda parts: [sample for part in parts for sample in part],
        )
        modules = {
            "IPython": types.SimpleNamespace(display=display),
            "IPython.display": display,
            "numpy": numpy,
        }
        names = {}
        with tempfile.TemporaryDirectory() as directory:
            sample = os.path.join(directory, "sample.wav")
            with open(sample, "wb") as f:
                f.write(b"RIFF voice")
            with mock.patch.dict(sys.modules, modules):
                for cell in code_cells():
                    source = "".join(cell["source"])
                    if source.startswith("%pip"):
                        continue
                    if "= !gcloud" in source:
                        names["bearer_token"] = ["made-up"]
                        continue
                    code = compile(
                        source, NOTEBOOK, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
                    )
                    with contextlib.redirect_stdout(io.StringIO()):
                        result = eval(code, names)
                        if inspect.isawaitable(result):
                            await result
                    if "SERVICE_URL =" in source:
                        self.assertRegex(
                            names["SERVICE_URL"], r"^wss://[\w.-]+\.googleapis\.com/"
                        )
                        names["SERVICE_URL"] = f"ws://127.0.0.1:{api.port}"
                    if "VOICE_SAMPLE =" in source:
                        names["VOICE_SAMPLE"] = sample

        (setup,) = api.setups
        self.assertRegex(
            setup["model"], r"^projects/.+/locations/us/publishers/google/"
        )
        voice = setup["generation_config"]["speech_config"]["voice_config"]
        self.assertEqual(
            base64.b64decode(voice["replicated_voice_config"]["voice_sample_audio"]),
            b"RIFF voice",
        )
        self.assertTrue(any("You said: Say the following" in str(s) for s in shown))
        self.assertEqual(shown[-1], ("audio", 7200, 24000))  # The mock's 0.3 s.
