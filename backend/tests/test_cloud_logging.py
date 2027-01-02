import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest

import main


def _server_log(**env: str) -> list[str]:
    """Runs the server until its token prefetch has failed; returns its log lines."""
    with tempfile.TemporaryDirectory() as home:
        proc = subprocess.Popen(
            [
                sys.executable,
                os.path.join(os.path.dirname(main.__file__), "main.py"),
                "--host=127.0.0.1",
            ],
            env={
                "HOME": home,
                "PATH": home,  # No gcloud.
                "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),  # For Windows' sockets.
                "NO_GCE_CHECK": "true",
                "PORT": "0",
                **env,
            },
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        watchdog = threading.Timer(60, proc.kill)
        watchdog.start()
        try:
            assert proc.stderr is not None
            lines = []
            for line in proc.stderr:
                lines.append(line)
                if "Token prefetch failed" in line:
                    proc.terminate()
            proc.wait()
        finally:
            watchdog.cancel()
            proc.kill()
            proc.communicate()
    return lines


class CloudLoggingTest(unittest.TestCase):
    def test_logs_json_on_cloud_run(self):
        entries = [json.loads(line) for line in _server_log(K_SERVICE="demo")]
        by_start = {entry["message"].split(" on ")[0]: entry for entry in entries}
        self.assertEqual(by_start["Serving"]["severity"], "INFO")
        self.assertRegex(
            by_start["Serving"]["time"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d.*\+00:00$"
        )
        self.assertEqual(
            by_start["Serving"]["logging.googleapis.com/sourceLocation"]["file"],
            "main.py",
        )
        failed = [e for e in entries if e["message"].startswith("Token prefetch")]
        self.assertEqual([e["severity"] for e in failed], ["WARNING"])

    def test_logs_plain_lines_elsewhere(self):
        serving = [line for line in _server_log() if "Serving on" in line]
        self.assertEqual(len(serving), 1)
        self.assertRegex(serving[0], r"^I\d{4} .*main\.py:\d+\] Serving on ")

    def test_a_traceback_stays_in_its_entry(self):
        with self.assertLogs() as logs:
            try:
                raise ValueError("broken")
            except ValueError:
                main.logging.exception("Request %s failed", "r1")
        line = main.cloud_logging.JsonFormatter().format(logs.records[0])
        self.assertNotIn("\n", line)
        entry = json.loads(line)
        self.assertEqual(entry["severity"], "ERROR")
        self.assertRegex(
            entry["message"],
            r"(?s)^Request r1 failed\nTraceback .*\nValueError: broken$",
        )


if __name__ == "__main__":
    unittest.main()
