import asyncio
import concurrent.futures
import datetime
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

from fake_program import fake_program
import get_credentials


def _token(minutes_left, source="fake"):
    expiry = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(
        minutes=minutes_left
    )
    return get_credentials.AccessToken(f"token-{source}", expiry, source)


class GetAccessTokenTest(unittest.TestCase):
    def setUp(self):
        with get_credentials._cache_lock:
            get_credentials._cached_token = None
            get_credentials._adc_credentials = None
        self.addCleanup(setattr, get_credentials, "_cached_token", None)
        self.addCleanup(setattr, get_credentials, "_adc_credentials", None)

    def use_sources(self, *fetchers):
        patcher = mock.patch.object(
            get_credentials,
            "_sources",
            tuple((f"source{i}", f) for i, f in enumerate(fetchers)),
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_falls_through_failing_sources(self):
        def failing():
            raise RuntimeError("Account restricted")

        self.use_sources(failing, lambda: _token(60, "gcloud"))
        self.assertEqual(get_credentials.get_access_token().source, "gcloud")

    def test_prefers_last_working_source_and_falls_back_when_it_fails(self):
        first_fail = True
        second_fail = False
        calls = []

        def first():
            calls.append("first")
            if first_fail:
                raise RuntimeError("Account restricted")
            return _token(60, "first")

        def second():
            calls.append("second")
            if second_fail:
                raise RuntimeError("LOAS expired")
            return _token(60, "second")

        self.use_sources(first, second)

        # Cold fetch tries sources in default order and learns that second works.
        self.assertEqual(get_credentials.get_access_token().source, "second")
        self.assertEqual(calls, ["first", "second"])

        # Subsequent refresh tries second directly without retrying first.
        calls.clear()
        get_credentials._cached_token = _token(1, "second")
        self.assertEqual(get_credentials.get_access_token().source, "second")
        self.assertEqual(calls, ["second"])

        # If the preferred source later fails, fall back and promote the new winner.
        calls.clear()
        first_fail = False
        second_fail = True
        get_credentials._cached_token = _token(1, "second")
        self.assertEqual(get_credentials.get_access_token().source, "first")
        self.assertEqual(calls, ["second", "first"])

        calls.clear()
        get_credentials._cached_token = _token(1, "first")
        self.assertEqual(get_credentials.get_access_token().source, "first")
        self.assertEqual(calls, ["first"])

    def test_invalidate_demotes_rejected_source_so_fallback_is_tried_next(self):
        calls = []

        def gcloud():
            calls.append("gcloud")
            return _token(60, "gcloud")

        def loas():
            calls.append("loas")
            return _token(60, "loas")

        self.use_sources(gcloud, loas)

        rejected = get_credentials.get_access_token()
        self.assertEqual(rejected.source, "gcloud")
        self.assertTrue(get_credentials.invalidate(rejected))

        # Next fetch tries loas before retrying the rejected gcloud source.
        calls.clear()
        replacement = get_credentials.get_access_token()
        self.assertEqual(replacement.source, "loas")
        self.assertEqual(calls, ["loas"])

        # Subsequent refreshes stay on loas.
        calls.clear()
        get_credentials._cached_token = _token(1, "loas")
        self.assertEqual(get_credentials.get_access_token().source, "loas")
        self.assertEqual(calls, ["loas"])

    def test_invalidate_still_retries_rejected_source_if_no_other_works(self):
        calls = []

        def gcloud():
            calls.append("gcloud")
            return _token(60, "gcloud")

        def failing():
            calls.append("failing")
            raise RuntimeError("not available")

        self.use_sources(gcloud, failing)

        first = get_credentials.get_access_token()
        self.assertEqual(first.source, "gcloud")
        self.assertTrue(get_credentials.invalidate(first))

        calls.clear()
        retried = get_credentials.get_access_token()
        self.assertEqual(retried.source, "gcloud")
        self.assertEqual(calls, ["failing", "gcloud"])

    def test_caches_until_near_expiry(self):
        fetch = mock.Mock(side_effect=[_token(60, "first"), _token(60, "second")])
        self.use_sources(fetch)
        self.assertEqual(get_credentials.get_access_token().source, "first")
        self.assertEqual(get_credentials.get_access_token().source, "first")
        self.assertEqual(fetch.call_count, 1)

        get_credentials._cached_token = _token(1, "stale")
        self.assertEqual(get_credentials.get_access_token().source, "second")

    def test_reports_every_failure(self):
        def failing_a():
            raise RuntimeError("no ADC")

        def failing_b():
            raise FileNotFoundError("no gcloud")

        self.use_sources(failing_a, failing_b)
        with self.assertRaisesRegex(RuntimeError, "no ADC.*no gcloud"):
            get_credentials.get_access_token()

    def test_waiting_callers_share_a_failed_fetch(self):
        release = threading.Event()

        def slow_failure():
            release.wait()
            raise RuntimeError("gcloud down")

        fetch = mock.Mock(side_effect=slow_failure)
        self.use_sources(fetch)
        errors = []

        def call():
            try:
                get_credentials.get_access_token()
            except RuntimeError as e:
                errors.append(str(e))

        threads = [threading.Thread(target=call) for _ in range(4)]
        threads[0].start()
        while not fetch.called:
            time.sleep(0.01)
        for thread in threads[1:]:
            thread.start()
        time.sleep(0.3)  # Lets the others queue on the lock.
        release.set()
        for thread in threads:
            thread.join(timeout=5)

        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(len(errors), 4)
        self.assertEqual(len(set(errors)), 1)
        self.assertIn("gcloud down", errors[0])

    def test_waiting_caller_gives_up_on_a_stuck_fetch(self):
        self.enterContext(mock.patch.object(get_credentials, "FETCH_TIMEOUT_S", 0.3))
        fetching, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        def stuck():
            fetching.set()
            release.wait(10)
            return _token(60, "late")

        self.use_sources(stuck)
        first = threading.Thread(target=get_credentials.get_access_token)
        first.start()
        self.assertTrue(fetching.wait(5))
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "Timed out after 0.3 s"):
            get_credentials.get_access_token()
        self.assertLess(time.monotonic() - started, 3)
        # The stuck fetch still caches its token for later callers.
        release.set()
        first.join(timeout=5)
        self.assertEqual(get_credentials.get_access_token().source, "late")

    def test_failed_refresh_reuses_a_still_valid_token(self):
        def failing():
            raise RuntimeError("gcloud down")

        self.use_sources(failing)
        get_credentials._cached_token = _token(1.5, "cached")
        with self.assertLogs(level="WARNING") as logs:
            self.assertEqual(get_credentials.get_access_token().source, "cached")
        output = "\n".join(logs.output)
        self.assertIn("Reusing the cached token from cached", output)
        self.assertIn("gcloud down", output)
        self.assertNotIn("token-cached", output)

        get_credentials._cached_token = _token(10 / 60, "almost-expired")
        with self.assertRaisesRegex(RuntimeError, "gcloud down"):
            get_credentials.get_access_token()

    def test_waiting_callers_reuse_a_still_valid_token_after_a_failure(self):
        get_credentials._cached_token = _token(1.5, "cached")
        release = threading.Event()

        def slow_failure():
            release.wait()
            raise RuntimeError("gcloud down")

        fetch = mock.Mock(side_effect=slow_failure)
        self.use_sources(fetch)
        sources = []
        threads = [
            threading.Thread(
                target=lambda: sources.append(get_credentials.get_access_token().source)
            )
            for _ in range(4)
        ]
        threads[0].start()
        while not fetch.called:
            time.sleep(0.01)
        for thread in threads[1:]:
            thread.start()
        time.sleep(0.3)  # Lets the others queue on the lock.
        release.set()
        for thread in threads:
            thread.join(timeout=5)

        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(sources, ["cached"] * 4)

    def test_waiting_caller_reuses_a_still_valid_token_during_a_stuck_fetch(self):
        self.enterContext(mock.patch.object(get_credentials, "FETCH_TIMEOUT_S", 0.3))
        get_credentials._cached_token = _token(1.5, "cached")
        fetching, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        def stuck():
            fetching.set()
            release.wait(10)
            return _token(60, "late")

        self.use_sources(stuck)
        first = threading.Thread(target=get_credentials.get_access_token)
        first.start()
        self.assertTrue(fetching.wait(5))
        started = time.monotonic()
        self.assertEqual(get_credentials.get_access_token().source, "cached")
        self.assertLess(time.monotonic() - started, 3)
        release.set()
        first.join(timeout=5)

    def test_retries_after_a_failed_fetch(self):
        fetch = mock.Mock(side_effect=[RuntimeError("down"), _token(60, "later")])
        self.use_sources(fetch)
        with self.assertRaises(RuntimeError):
            get_credentials.get_access_token()
        self.assertEqual(get_credentials.get_access_token().source, "later")

    def test_invalidate_drops_only_the_cached_token(self):
        cached = _token(60, "cached")
        get_credentials._cached_token = cached
        self.assertFalse(get_credentials.invalidate(_token(60, "other")))
        self.assertIs(get_credentials._cached_token, cached)
        # Matched by the token itself, whichever object carries it.
        self.assertTrue(get_credentials.invalidate(_token(60, "cached")))
        self.assertIsNone(get_credentials._cached_token)
        self.assertFalse(get_credentials.invalidate(cached))

    def test_new_login_replaces_the_cached_token(self):
        with tempfile.TemporaryDirectory() as config_dir:
            adc_file = os.path.join(config_dir, "application_default_credentials.json")

            def adc():
                with open(adc_file) as f:
                    return _token(60, f.read())

            def log_in(account, mtime):
                with open(adc_file, "w") as f:
                    f.write(account)
                os.utime(adc_file, (mtime, mtime))

            env = {"CLOUDSDK_CONFIG": config_dir, "GOOGLE_APPLICATION_CREDENTIALS": ""}
            sources = (("ADC", adc), ("LOAS", lambda: _token(60, "loas")))
            with (
                mock.patch.dict(os.environ, env),
                mock.patch.object(get_credentials, "_SOURCES", sources),
                mock.patch.object(get_credentials, "_sources", sources),
            ):
                self.assertEqual(get_credentials.get_access_token().source, "loas")
                # A first login is tried before the source that worked without one.
                log_in("first", 1000)
                self.assertEqual(get_credentials.get_access_token().source, "first")
                log_in("second", 2000)
                self.assertEqual(
                    asyncio.run(get_credentials.fetch_access_token()).source, "second"
                )
                token = get_credentials.cached_token()
                self.assertIs(get_credentials.get_access_token(), token)

    def test_invalidated_token_is_not_reused_when_refresh_fails(self):
        cached = _token(60, "cached")
        get_credentials._cached_token = cached
        get_credentials.invalidate(cached)

        def failing():
            raise RuntimeError("Account restricted")

        self.use_sources(failing)
        with self.assertRaisesRegex(RuntimeError, "Account restricted"):
            get_credentials.get_access_token()

    def test_adc_without_token_falls_through(self):
        adc = mock.Mock(token=None, expiry=None)
        self.enterContext(mock.patch.object(get_credentials, "_adc_credentials", None))
        with mock.patch.object(
            get_credentials.google.auth, "default", return_value=(adc, "project")
        ):
            self.use_sources(
                get_credentials._token_from_adc, lambda: _token(60, "gcloud")
            )
            self.assertEqual(get_credentials.get_access_token().source, "gcloud")
        adc.refresh.assert_called_once()

    def test_adc_rejects_invalid_and_malformed_tokens_and_falls_through(self):
        missing_tokens = (
            None,
            "",
            "   ",
            "\n\t\r ",
            12345,
            True,
            b"tok.secret",
            ["t"],
        )
        for raw in missing_tokens:
            with self.subTest(missing=raw):
                get_credentials._cached_token = None
                adc = mock.Mock(token=raw, expiry=None)
                with (
                    mock.patch.object(get_credentials, "_adc_credentials", adc),
                    mock.patch.object(
                        get_credentials.google.auth,
                        "default",
                        return_value=(adc, "project"),
                    ),
                ):
                    with self.assertRaisesRegex(RuntimeError, "no token") as ctx:
                        get_credentials._token_from_adc()
                    self.assertIsNone(get_credentials._adc_credentials)
                    self.assertNotIn("tok.secret", str(ctx.exception))
                    self.use_sources(
                        get_credentials._token_from_adc, lambda: _token(60, "gcloud")
                    )
                    token = get_credentials.get_access_token()
                    self.assertIsNone(get_credentials._adc_credentials)
                self.assertEqual(token.source, "gcloud")
                self.assertEqual(get_credentials._cached_token, token)

        malformed_tokens = (
            "tok.secret\r\nX-Injected: 1",
            "tok.secret extra",
            "tok.secret\textra",
            "tok.secret\x00",
            "\x1ftok.secret",
            "tok.secret\x0c",
            "tok.secret\x7f",
            "tok.secret\u00e9",
            "\u00a0",
        )
        for raw in malformed_tokens:
            with self.subTest(malformed=raw):
                get_credentials._cached_token = None
                adc = mock.Mock(token=raw, expiry=None)
                with (
                    mock.patch.object(get_credentials, "_adc_credentials", adc),
                    mock.patch.object(
                        get_credentials.google.auth,
                        "default",
                        return_value=(adc, "project"),
                    ),
                ):
                    with self.assertRaisesRegex(RuntimeError, "malformed token") as ctx:
                        get_credentials._token_from_adc()
                    self.assertIsNone(get_credentials._adc_credentials)
                    self.assertNotIn("tok.secret", str(ctx.exception))
                    self.assertNotIn("X-Injected", str(ctx.exception))
                    self.use_sources(
                        get_credentials._token_from_adc, lambda: _token(60, "gcloud")
                    )
                    token = get_credentials.get_access_token()
                    self.assertIsNone(get_credentials._adc_credentials)
                self.assertEqual(token.source, "gcloud")
                self.assertEqual(get_credentials._cached_token, token)

        # Surrounding ASCII whitespace on a valid ADC token is trimmed.
        adc = mock.Mock(token="  adc-tok \r\n", expiry=None)
        with mock.patch.object(get_credentials, "_adc_credentials", adc):
            token = get_credentials._token_from_adc()
        self.assertEqual((token.token, token.source), ("adc-tok", "adc"))

    def test_adc_token(self):
        adc = mock.Mock(token="adc-token", expiry=None)
        self.enterContext(mock.patch.object(get_credentials, "_adc_credentials", None))
        with mock.patch.object(
            get_credentials.google.auth, "default", return_value=(adc, "project")
        ) as default:
            token = get_credentials._token_from_adc()
            get_credentials._token_from_adc()
        self.assertEqual((token.token, token.source), ("adc-token", "adc"))
        self.assertIsInstance(
            adc.refresh.call_args.args[0], get_credentials._TimedRequest
        )
        self.assertIsNotNone(token.expiry.tzinfo)
        # The credentials object is created once and refreshed on each call.
        default.assert_called_once()
        self.assertEqual(adc.refresh.call_count, 2)

    def test_adc_is_reloaded_after_a_rejection_or_a_failed_refresh(self):
        future = get_credentials._utcnow() + datetime.timedelta(minutes=60)
        first = mock.Mock(token="tok-first", expiry=future)
        second = mock.Mock(token="tok-second", expiry=future)
        third = mock.Mock(token="tok-third", expiry=future)
        self.use_sources(get_credentials._token_from_adc)
        with mock.patch.object(
            get_credentials.google.auth,
            "default",
            side_effect=[(first, "p"), (second, "p"), (third, "p")],
        ):
            rejected = get_credentials.get_access_token()
            self.assertEqual(rejected.token, "tok-first")
            get_credentials.invalidate(rejected)
            self.assertEqual(get_credentials.get_access_token().token, "tok-second")

            second.refresh.side_effect = RuntimeError("revoked")
            get_credentials._cached_token = None
            with self.assertRaisesRegex(RuntimeError, "revoked"):
                get_credentials.get_access_token()
            self.assertEqual(get_credentials.get_access_token().token, "tok-third")

    def test_adc_requests_time_out_sooner_than_google_auth_default(self):
        session = mock.Mock()
        request = get_credentials._TimedRequest(session=session)
        request("https://oauth2.googleapis.com/token", method="POST")
        self.assertEqual(
            session.request.call_args.kwargs["timeout"],
            get_credentials.ADC_REQUEST_TIMEOUT_S,
        )
        # A caller's own timeout (the metadata server's, say) still wins.
        request("http://metadata.google.internal", timeout=3)
        self.assertEqual(session.request.call_args.kwargs["timeout"], 3)

    def test_gcloud_token_parses_expiry(self):
        payload = json.dumps(
            {
                "token": "gcloud-tok",
                "expiry": {"datetime": "2030-01-01T00:00:00+00:00"},
            }
        )
        completed = subprocess.CompletedProcess(
            args=["gcloud"], returncode=0, stdout=payload, stderr=""
        )
        with (
            mock.patch.object(
                get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
            ),
            mock.patch.object(get_credentials, "_run_gcloud", return_value=completed),
        ):
            token = get_credentials._token_from_gcloud()
        self.assertEqual((token.token, token.source), ("gcloud-tok", "gcloud"))
        self.assertEqual(
            token.expiry, datetime.datetime(2030, 1, 1, tzinfo=datetime.timezone.utc)
        )

    def test_as_utc_normalizes_naive_and_non_utc_datetimes(self):
        class _NullOffsetTz(datetime.tzinfo):
            def utcoffset(self, dt):
                return None

            def dst(self, dt):
                return None

            def tzname(self, dt):
                return None

        before = get_credentials._utcnow()
        assumed = get_credentials._as_utc(None)
        after = get_credentials._utcnow()
        self.assertEqual(assumed.tzinfo, datetime.timezone.utc)
        self.assertGreaterEqual(assumed, before + get_credentials._ASSUMED_LIFETIME)
        self.assertLessEqual(assumed, after + get_credentials._ASSUMED_LIFETIME)

        naive = datetime.datetime(2030, 1, 1, 12, 30, 0)
        from_naive = get_credentials._as_utc(naive)
        self.assertEqual(
            from_naive,
            datetime.datetime(2030, 1, 1, 12, 30, 0, tzinfo=datetime.timezone.utc),
        )
        self.assertEqual(from_naive.tzinfo, datetime.timezone.utc)

        null_offset = datetime.datetime(2030, 1, 1, 12, 30, 0, tzinfo=_NullOffsetTz())
        from_null_offset = get_credentials._as_utc(null_offset)
        self.assertEqual(
            from_null_offset,
            datetime.datetime(2030, 1, 1, 12, 30, 0, tzinfo=datetime.timezone.utc),
        )
        self.assertEqual(from_null_offset.tzinfo, datetime.timezone.utc)

        offset_cases = (
            (
                "2030-01-01T02:00:00+02:00",
                datetime.datetime(2030, 1, 1, 0, 0, 0, tzinfo=datetime.timezone.utc),
                "2030-01-01T00:00:00+00:00",
            ),
            (
                "2030-01-01T19:30:00-04:30",
                datetime.datetime(2030, 1, 2, 0, 0, 0, tzinfo=datetime.timezone.utc),
                "2030-01-02T00:00:00+00:00",
            ),
            (
                "2030-01-01T00:00:00+00:00",
                datetime.datetime(2030, 1, 1, 0, 0, 0, tzinfo=datetime.timezone.utc),
                "2030-01-01T00:00:00+00:00",
            ),
        )
        for iso_value, expected, expected_iso in offset_cases:
            with self.subTest(iso_value=iso_value):
                got = get_credentials._as_utc(
                    datetime.datetime.fromisoformat(iso_value)
                )
                self.assertEqual(got, expected)
                self.assertEqual(got.tzinfo, datetime.timezone.utc)
                self.assertEqual(got.isoformat(), expected_iso)

    def test_gcloud_and_adc_convert_non_utc_expiry_to_utc(self):
        payload = json.dumps(
            {
                "token": "gcloud-tz-tok",
                "expiry": {"datetime": "2030-01-01T02:00:00+02:00"},
            }
        )
        completed = subprocess.CompletedProcess(
            args=["gcloud"], returncode=0, stdout=payload, stderr=""
        )
        with (
            mock.patch.object(
                get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
            ),
            mock.patch.object(get_credentials, "_run_gcloud", return_value=completed),
        ):
            self.use_sources(get_credentials._token_from_gcloud)
            with self.assertLogs(level="INFO") as logs:
                token = get_credentials.get_access_token()
        self.assertEqual(
            token.expiry,
            datetime.datetime(2030, 1, 1, 0, 0, tzinfo=datetime.timezone.utc),
        )
        self.assertEqual(token.expiry.tzinfo, datetime.timezone.utc)
        self.assertEqual(token.expiry.isoformat(), "2030-01-01T00:00:00+00:00")
        output = "\n".join(logs.output)
        self.assertIn("expires 2030-01-01T00:00:00+00:00", output)
        self.assertNotIn("+02:00", output)

        adc_expiry = datetime.datetime(
            2030, 1, 1, 19, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5))
        )
        adc = mock.Mock(token="adc-tz-tok", expiry=adc_expiry)
        with mock.patch.object(get_credentials, "_adc_credentials", adc):
            adc_token = get_credentials._token_from_adc()
        self.assertEqual(
            adc_token.expiry,
            datetime.datetime(2030, 1, 2, 0, 0, tzinfo=datetime.timezone.utc),
        )
        self.assertEqual(adc_token.expiry.tzinfo, datetime.timezone.utc)

    def test_gcloud_stdin_closed_prevents_interactive_hang(self):
        # A real child that reads stdin gets EOF immediately instead of waiting
        # for the 30 s timeout when stdin is wired to DEVNULL.
        with tempfile.TemporaryDirectory() as bin_dir:
            fake_program(
                bin_dir,
                "gcloud",
                "import sys\n"
                "if sys.stdin.readline():\n"
                "    sys.exit('unexpected stdin')\n"
                """print('{"token": "eof-gcloud-tok"}')\n""",
            )
            with mock.patch.dict(os.environ, {"PATH": bin_dir}):
                token = get_credentials._token_from_gcloud()
        self.assertEqual((token.token, token.source), ("eof-gcloud-tok", "gcloud"))

    def test_gcloud_that_hangs_ends_at_the_time_limit(self):
        # On Windows the limit used to end only the cmd.exe that runs gcloud.cmd,
        # and the fetch went on until the real gcloud gave up.
        with tempfile.TemporaryDirectory() as bin_dir:
            fake_program(bin_dir, "gcloud", "import time\ntime.sleep(40)\n")
            with (
                mock.patch.dict(os.environ, {"PATH": bin_dir}),
                mock.patch.object(get_credentials, "_GCLOUD_TIMEOUT_S", 2),
            ):
                start = time.monotonic()
                with self.assertRaises(subprocess.TimeoutExpired):
                    get_credentials._token_from_gcloud()
        self.assertLess(time.monotonic() - start, 20)

    def test_gcloud_rejects_non_dict_json_and_invalid_tokens(self):
        non_dict_payloads = ("null", "[]", '["tok"]', '"tok"', "123", "true")
        for payload in non_dict_payloads:
            with self.subTest(non_dict=payload):
                completed = subprocess.CompletedProcess(
                    args=["gcloud"], returncode=0, stdout=payload, stderr=""
                )
                with (
                    mock.patch.object(
                        get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
                    ),
                    mock.patch.object(
                        get_credentials, "_run_gcloud", return_value=completed
                    ),
                ):
                    with self.assertRaisesRegex(RuntimeError, "unexpected JSON"):
                        get_credentials._token_from_gcloud()

        invalid_token_objects = (
            {"refresh_token": "secret-should-not-leak"},
            {"token": None, "refresh_token": "secret-should-not-leak"},
            {"token": ""},
            {"token": "   \t\n  "},
            {"token": 123},
            {"token": True},
            {"token": ["tok"]},
            {"token": {"nested": "tok"}},
        )
        for obj in invalid_token_objects:
            with self.subTest(invalid_token=obj):
                completed = subprocess.CompletedProcess(
                    args=["gcloud"],
                    returncode=0,
                    stdout=json.dumps(obj),
                    stderr="",
                )
                with (
                    mock.patch.object(
                        get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
                    ),
                    mock.patch.object(
                        get_credentials, "_run_gcloud", return_value=completed
                    ),
                ):
                    with self.assertRaisesRegex(RuntimeError, "no token") as ctx:
                        get_credentials._token_from_gcloud()
                self.assertNotIn("secret-should-not-leak", str(ctx.exception))

        # Surrounding whitespace on a valid token is trimmed.
        completed = subprocess.CompletedProcess(
            args=["gcloud"],
            returncode=0,
            stdout=json.dumps({"token": "  gcloud-tok \n"}),
            stderr="",
        )
        with (
            mock.patch.object(
                get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
            ),
            mock.patch.object(get_credentials, "_run_gcloud", return_value=completed),
        ):
            token = get_credentials._token_from_gcloud()
        self.assertEqual((token.token, token.source), ("gcloud-tok", "gcloud"))

        malformed_tokens = (
            "tok.secret\r\nX-Injected: 1",
            "tok.secret extra",
            "tok.secret\textra",
            "tok.secret\x00",
            "tok.secret\x0c",
            "tok.secret\x7f",
            "tok.secret\u00e9",
            "\u00a0",
        )
        for bad in malformed_tokens:
            with self.subTest(malformed=bad):
                completed = subprocess.CompletedProcess(
                    args=["gcloud"],
                    returncode=0,
                    stdout=json.dumps({"token": bad}),
                    stderr="",
                )
                with (
                    mock.patch.object(
                        get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
                    ),
                    mock.patch.object(
                        get_credentials, "_run_gcloud", return_value=completed
                    ),
                ):
                    with self.assertRaisesRegex(RuntimeError, "malformed token") as ctx:
                        get_credentials._token_from_gcloud()
                self.assertNotIn("tok.secret", str(ctx.exception))
                self.assertNotIn("X-Injected", str(ctx.exception))

    def test_gcloud_invalid_token_falls_through_and_is_not_cached(self):
        for payload in (
            '{"token": ""}',
            '{"token": null}',
            '{"token": "   "}',
            '{"token": "tok.abc\\r\\nX-Injected: 1"}',
            '{"token": "tok.abc def"}',
            "null",
        ):
            with self.subTest(payload=payload):
                get_credentials._cached_token = None
                completed = subprocess.CompletedProcess(
                    args=["gcloud"], returncode=0, stdout=payload, stderr=""
                )
                with (
                    mock.patch.object(
                        get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
                    ),
                    mock.patch.object(
                        get_credentials, "_run_gcloud", return_value=completed
                    ),
                ):
                    self.use_sources(
                        get_credentials._token_from_gcloud,
                        lambda: _token(60, "loas"),
                    )
                    token = get_credentials.get_access_token()
                self.assertEqual(token.source, "loas")
                self.assertEqual(get_credentials._cached_token, token)

                # With no fallback source, nothing is cached and RuntimeError is raised.
                get_credentials._cached_token = None
                with (
                    mock.patch.object(
                        get_credentials.shutil, "which", return_value="/usr/bin/gcloud"
                    ),
                    mock.patch.object(
                        get_credentials, "_run_gcloud", return_value=completed
                    ),
                ):
                    self.use_sources(get_credentials._token_from_gcloud)
                    with self.assertRaises(RuntimeError):
                        get_credentials.get_access_token()
                self.assertIsNone(get_credentials._cached_token)

    def test_loas_token_closes_stdin_and_captures_stderr_on_failure(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            helper = fake_program(
                tmpdir,
                "common_bag_ws_proxy.par",
                "import sys\n"
                "if sys.stdin.readline():\n"
                "    sys.exit('unexpected stdin')\n"
                "print('noisy banner')\n"
                "print('loas-tok')\n",
            )
            with mock.patch.object(get_credentials, "_PROXY_PAR", helper):
                token = get_credentials._token_from_loas()
            self.assertEqual((token.token, token.source), ("loas-tok", "loas"))

            # On failure, stderr is captured into the RuntimeError instead of
            # leaking directly to the server's terminal.
            helper = fake_program(
                tmpdir,
                "common_bag_ws_proxy.par",
                "import sys\n"
                "print('first warning', file=sys.stderr)\n"
                "print('gcert required', file=sys.stderr)\n"
                "sys.exit(2)\n",
            )
            with mock.patch.object(get_credentials, "_PROXY_PAR", helper):
                with self.assertRaisesRegex(RuntimeError, "^gcert required$"):
                    get_credentials._token_from_loas()

            # Non-zero exit with empty stderr falls back to the exit code.
            helper = fake_program(
                tmpdir, "common_bag_ws_proxy.par", "raise SystemExit(3)\n"
            )
            with mock.patch.object(get_credentials, "_PROXY_PAR", helper):
                with self.assertRaisesRegex(RuntimeError, "^exit code 3$"):
                    get_credentials._token_from_loas()

            # Mocked call verifies subprocess.run kwargs explicitly.
            completed = subprocess.CompletedProcess(
                args=[helper], returncode=0, stdout="mock-loas\n", stderr=""
            )
            with (
                mock.patch.object(get_credentials, "_PROXY_PAR", helper),
                mock.patch.object(
                    get_credentials.subprocess, "run", return_value=completed
                ) as run_mock,
            ):
                token = get_credentials._token_from_loas()
            self.assertEqual(token.token, "mock-loas")
            self.assertEqual(run_mock.call_args.kwargs.get("stdin"), subprocess.DEVNULL)
            self.assertTrue(run_mock.call_args.kwargs.get("capture_output"))

    def test_loas_rejects_empty_and_malformed_tokens_and_does_not_cache(self):
        with mock.patch.object(get_credentials.os.path, "exists", return_value=True):
            # CRLF line endings, surrounding spaces, and trailing blank lines are trimmed.
            completed = subprocess.CompletedProcess(
                args=["par"],
                returncode=0,
                stdout="noisy banner\r\n  loas-tok \r\n\r\n",
                stderr="",
            )
            with mock.patch.object(
                get_credentials.subprocess, "run", return_value=completed
            ):
                token = get_credentials._token_from_loas()
            self.assertEqual((token.token, token.source), ("loas-tok", "loas"))

            for empty_stdout in ("", "   \t\r\n  "):
                with self.subTest(empty_stdout=empty_stdout):
                    completed = subprocess.CompletedProcess(
                        args=["par"], returncode=0, stdout=empty_stdout, stderr=""
                    )
                    with mock.patch.object(
                        get_credentials.subprocess, "run", return_value=completed
                    ):
                        with self.assertRaisesRegex(RuntimeError, "no token"):
                            get_credentials._token_from_loas()

            malformed_outputs = (
                "WARNING: gcert expired\n",
                "noisy banner\ntok.secret extra\n",
                "tok.secret\textra\n",
                "tok.secret\rX-Injected\n",
                "tok.secret\x00\n",
                "tok.secret\x0bdef\n",
                "tok.secret\x0c\n",
                "tok.secret\x7f\n",
                "tok.secret\u00e9\n",
            )
            for bad_stdout in malformed_outputs:
                with self.subTest(malformed_stdout=bad_stdout):
                    get_credentials._cached_token = None
                    completed = subprocess.CompletedProcess(
                        args=["par"], returncode=0, stdout=bad_stdout, stderr=""
                    )
                    with mock.patch.object(
                        get_credentials.subprocess, "run", return_value=completed
                    ):
                        with self.assertRaisesRegex(
                            RuntimeError, "malformed token"
                        ) as ctx:
                            get_credentials._token_from_loas()
                        self.assertNotIn("tok.secret", str(ctx.exception))
                        self.assertNotIn("X-Injected", str(ctx.exception))
                        self.use_sources(get_credentials._token_from_loas)
                        with self.assertRaises(RuntimeError):
                            get_credentials.get_access_token()
                    self.assertIsNone(get_credentials._cached_token)

    def test_chain_credentials_refresh(self):
        self.use_sources(lambda: _token(60))
        creds = get_credentials.ChainCredentials()
        creds.refresh(None)
        self.assertEqual(creds.token, "token-fake")
        self.assertIsNone(creds.expiry.tzinfo)
        self.assertTrue(creds.valid)
        self.assertFalse(creds.expired)

    def test_chain_credentials_follow_cache_invalidation(self):
        fetch = mock.Mock(side_effect=[_token(60, "first"), _token(60, "second")])
        self.use_sources(fetch)
        creds = get_credentials.ChainCredentials()
        creds.refresh(None)
        self.assertEqual(creds.token, "token-first")
        self.assertFalse(creds.expired)
        self.assertTrue(creds.valid)

        # Dropping the cached token (e.g. after a Live API 1008 or simulator
        # 401) must mark ChainCredentials expired so google-genai refreshes.
        cached = get_credentials._cached_token
        assert cached is not None
        self.assertTrue(get_credentials.invalidate(cached))
        self.assertTrue(creds.expired)
        self.assertFalse(creds.valid)
        self.assertEqual(
            creds.token_state,
            get_credentials.google.auth.credentials.TokenState.INVALID,
        )

        creds.refresh(None)
        self.assertEqual(creds.token, "token-second")
        self.assertFalse(creds.expired)
        self.assertTrue(creds.valid)

        # A newer token cached by another caller also marks the old copy stale.
        get_credentials._cached_token = _token(60, "third")
        self.assertTrue(creds.expired)
        self.assertFalse(creds.valid)
        creds.refresh(None)
        self.assertEqual(creds.token, "token-third")
        self.assertEqual(fetch.call_count, 2)

    def test_chain_credentials_expiry_matches_expiry_margin(self):
        token_state = get_credentials.google.auth.credentials.TokenState
        # Between _EXPIRY_MARGIN (2m) and google-auth's REFRESH_THRESHOLD (3m45s),
        # _fresh_cached_token() reuses the token, so ChainCredentials must treat it
        # as fresh instead of triggering redundant refresh() calls.
        three_min = _token(3, "three-min")
        fetch = mock.Mock(return_value=three_min)
        self.use_sources(fetch)
        creds = get_credentials.ChainCredentials()
        creds.refresh(None)
        self.assertIsNotNone(get_credentials._fresh_cached_token())
        self.assertFalse(creds.expired)
        self.assertTrue(creds.valid)
        self.assertEqual(creds.token_state, token_state.FRESH)

        # Within _EXPIRY_MARGIN (1.5m left): stale and expired, matching cache.
        near_expiry = _token(1.5, "three-min")
        get_credentials._cached_token = near_expiry
        creds.expiry = near_expiry.expiry.replace(tzinfo=None)
        self.assertIsNone(get_credentials._fresh_cached_token())
        self.assertTrue(creds.expired)
        self.assertFalse(creds.valid)
        self.assertEqual(creds.token_state, token_state.STALE)

        # Past expiry: invalid and expired.
        past = _token(-1, "three-min")
        get_credentials._cached_token = past
        creds.expiry = past.expiry.replace(tzinfo=None)
        self.assertTrue(creds.expired)
        self.assertFalse(creds.valid)
        self.assertEqual(creds.token_state, token_state.INVALID)

        # No expiry set while matching cache: fresh and valid.
        no_expiry = get_credentials.ChainCredentials()
        no_expiry.token = past.token
        self.assertIsNone(no_expiry.expiry)
        self.assertFalse(no_expiry.expired)
        self.assertTrue(no_expiry.valid)
        self.assertEqual(no_expiry.token_state, token_state.FRESH)

    def test_track_credentials_token_records_refresh_and_read(self):
        first = _token(60, "first")
        second = _token(60, "second")
        self.use_sources(mock.Mock(side_effect=[first, second]))
        creds = get_credentials.ChainCredentials()

        # Refresh inside track_credentials_token records the refreshed AccessToken.
        with get_credentials.track_credentials_token() as capture:
            creds.refresh(None)
        self.assertIs(capture.token, first)

        # Reading creds.token without refreshing also records the cached AccessToken.
        with get_credentials.track_credentials_token() as capture:
            self.assertEqual(creds.token, first.token)
        self.assertIs(capture.token, first)

        # Overwriting creds.token with an unrelated string clears the AccessToken.
        creds.token = "manual-token"
        with get_credentials.track_credentials_token() as capture:
            self.assertEqual(creds.token, "manual-token")
        self.assertIsNone(capture.token)


class FetchAccessTokenTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        get_credentials._cached_token = None
        self.addCleanup(setattr, get_credentials, "_cached_token", None)
        self.enterContext(mock.patch.object(get_credentials, "FETCH_TIMEOUT_S", 0.3))
        self.release = threading.Event()
        self._real_executor = get_credentials._EXECUTOR
        self._executor = concurrent.futures.ThreadPoolExecutor(
            max_workers=self._real_executor._max_workers,
            thread_name_prefix="test-token",
        )
        self.enterContext(
            mock.patch.object(get_credentials, "_EXECUTOR", self._executor)
        )
        self.addCleanup(self._drain_executor)

    def _drain_executor(self):
        self.release.set()
        self._executor.shutdown(wait=True, cancel_futures=True)

    def use_source(self, fetch):
        self.enterContext(
            mock.patch.object(get_credentials, "_sources", (("source", fetch),))
        )
        # Join worker threads before unpatching _sources so a late worker can't
        # hold _lock into the next test or fall through to real sources.
        self.addCleanup(self._drain_executor)

    def stuck(self):
        self.release.wait(10)
        raise RuntimeError("stuck source")

    async def test_fresh_cached_token_needs_no_thread(self):
        get_credentials._cached_token = _token(60, "cached")
        self.enterContext(
            mock.patch.object(get_credentials, "_EXECUTOR", mock.Mock(spec=[]))
        )
        token = await get_credentials.fetch_access_token()
        self.assertEqual(token.source, "cached")

    async def test_fetches_on_the_token_threads(self):
        threads = []

        def fetch():
            threads.append(threading.current_thread().name)
            return _token(60, "fetched")

        self.enterContext(
            mock.patch.object(get_credentials, "_EXECUTOR", self._real_executor)
        )
        self.use_source(fetch)
        self.assertEqual((await get_credentials.fetch_access_token()).source, "fetched")
        self.assertEqual(len(threads), 1)
        self.assertTrue(threads[0].startswith("token"), threads)

    async def test_deadline_reuses_a_still_valid_token(self):
        get_credentials._cached_token = _token(1.5, "cached")
        self.use_source(self.stuck)
        token = await get_credentials.fetch_access_token()
        self.assertEqual(token.source, "cached")

    async def test_deadline_without_a_usable_token_raises(self):
        self.use_source(self.stuck)
        with self.assertRaisesRegex(RuntimeError, "Timed out after 0.3 s"):
            await get_credentials.fetch_access_token()

    async def test_calls_queued_behind_busy_threads_fall_back_at_the_deadline(self):
        get_credentials._cached_token = _token(1.5, "cached")
        self.use_source(self.stuck)
        calls = [
            get_credentials.fetch_access_token()
            for _ in range(get_credentials._EXECUTOR._max_workers + 2)
        ]
        async with asyncio.timeout(2):
            tokens = await asyncio.gather(*calls)
        self.assertEqual({t.source for t in tokens}, {"cached"})

    async def test_unbounded_waits_past_the_deadline(self):
        def slow():
            time.sleep(0.6)
            return _token(60, "slow")

        self.use_source(slow)
        token = await get_credentials.fetch_access_token(bounded=False)
        self.assertEqual(token.source, "slow")

    async def test_track_credentials_token_propagates_to_thread_and_isolates_tasks(
        self,
    ):
        tok_a = _token(60, "a")
        tok_b = _token(60, "b")
        self.use_source(mock.Mock(side_effect=[tok_a, tok_b]))
        creds = get_credentials.ChainCredentials()
        a_refreshed = asyncio.Event()
        b_done = asyncio.Event()

        async def task_a():
            with get_credentials.track_credentials_token() as capture:
                await asyncio.to_thread(creds.refresh, None)
                a_refreshed.set()
                await b_done.wait()
                return capture.token

        async def task_b():
            await a_refreshed.wait()
            get_credentials.invalidate(tok_a)
            with get_credentials.track_credentials_token() as capture:
                await asyncio.to_thread(creds.refresh, None)
                b_done.set()
                return capture.token

        got_a, got_b = await asyncio.gather(task_a(), task_b())
        self.assertIs(got_a, tok_a)
        self.assertIs(got_b, tok_b)


if __name__ == "__main__":
    unittest.main()
