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
            get_credentials._preferred_source = None
            get_credentials._demoted_sources.clear()
            get_credentials._source_by_tag.clear()
            get_credentials._recent_invalidations.clear()
        self.addCleanup(setattr, get_credentials, "_cached_token", None)
        self.addCleanup(setattr, get_credentials, "_adc_credentials", None)
        self.addCleanup(setattr, get_credentials, "_preferred_source", None)
        self.addCleanup(get_credentials._demoted_sources.clear)
        self.addCleanup(get_credentials._source_by_tag.clear)
        self.addCleanup(get_credentials._recent_invalidations.clear)

    def use_sources(self, *fetchers):
        patcher = mock.patch.object(
            get_credentials,
            "_SOURCES",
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
        # Same rejected token is returned as last resort without re-caching it
        # or un-demoting gcloud.
        self.assertIsNone(get_credentials.cached_token())
        self.assertIsNone(get_credentials._preferred_source)
        self.assertIn(("source0", gcloud), get_credentials._demoted_sources)

    def test_invalidate_skips_other_source_returning_same_rejected_token(self):
        calls = []

        def adc():
            calls.append("adc")
            return get_credentials.AccessToken(
                "shared-adc-tok",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "adc",
            )

        def gcloud():
            calls.append("gcloud")
            return get_credentials.AccessToken(
                "shared-adc-tok",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def loas():
            calls.append("loas")
            return get_credentials.AccessToken(
                "valid-loas-tok",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "loas",
            )

        self.use_sources(adc, gcloud, loas)

        first = get_credentials.get_access_token()
        self.assertEqual((first.source, first.token), ("adc", "shared-adc-tok"))
        self.assertTrue(get_credentials.invalidate(first))

        # Next fetch tries gcloud first (adc is demoted), recognizes the same
        # rejected token string, demotes gcloud, and falls through to loas.
        calls.clear()
        with self.assertLogs(level="INFO") as logs:
            replacement = get_credentials.get_access_token()
        self.assertEqual(
            (replacement.source, replacement.token), ("loas", "valid-loas-tok")
        )
        self.assertEqual(calls, ["gcloud", "loas"])
        self.assertEqual(get_credentials.cached_token(), replacement)
        self.assertEqual(get_credentials._preferred_source, ("source2", loas))
        self.assertIn(("source0", adc), get_credentials._demoted_sources)
        self.assertIn(("source1", gcloud), get_credentials._demoted_sources)
        self.assertNotIn(("source2", loas), get_credentials._demoted_sources)
        output = "\n".join(logs.output)
        self.assertIn("matches a recently invalidated token", output)
        self.assertNotIn("shared-adc-tok", output)
        self.assertNotIn("valid-loas-tok", output)

    def test_demoted_source_does_not_recache_rejected_token_but_commits_fresh_one(
        self,
    ):
        # 1. Sticky rejected token stays uncached and source stays demoted so
        # a recovered alternative is tried immediately on the next call.
        loas_works = False
        calls = []

        def gcloud_sticky():
            calls.append("gcloud")
            return get_credentials.AccessToken(
                "tok-gcloud-sticky",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def loas():
            calls.append("loas")
            if not loas_works:
                raise RuntimeError("gcert expired")
            return get_credentials.AccessToken(
                "tok-loas-good",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "loas",
            )

        self.use_sources(gcloud_sticky, loas)

        first = get_credentials.get_access_token()
        self.assertTrue(get_credentials.invalidate(first))
        calls.clear()
        retried = get_credentials.get_access_token()
        self.assertEqual(calls, ["loas", "gcloud"])
        self.assertEqual(retried.token, "tok-gcloud-sticky")
        self.assertIsNone(get_credentials.cached_token())
        self.assertIsNone(get_credentials._preferred_source)
        self.assertIn(("source0", gcloud_sticky), get_credentials._demoted_sources)

        loas_works = True
        calls.clear()
        recovered = get_credentials.get_access_token()
        self.assertEqual(calls, ["loas"])
        self.assertEqual((recovered.source, recovered.token), ("loas", "tok-loas-good"))
        self.assertEqual(get_credentials.cached_token(), recovered)
        self.assertEqual(get_credentials._preferred_source, ("source1", loas))

        # 2. A genuinely fresh token from a demoted source commits and
        # un-demotes the source when alternatives fail.
        get_credentials._cached_token = None
        get_credentials._preferred_source = None
        get_credentials._demoted_sources.clear()
        get_credentials._source_by_tag.clear()
        get_credentials._recent_invalidations.clear()
        calls.clear()
        gcloud_n = 0

        def gcloud_rotates():
            nonlocal gcloud_n
            gcloud_n += 1
            calls.append("gcloud")
            return get_credentials.AccessToken(
                f"tok-gcloud-v{gcloud_n}",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def failing_alt():
            calls.append("alt")
            raise RuntimeError("alt unavailable")

        self.use_sources(gcloud_rotates, failing_alt)
        old = get_credentials.get_access_token()
        self.assertTrue(get_credentials.invalidate(old))
        calls.clear()
        fresh = get_credentials.get_access_token()
        self.assertEqual(calls, ["alt", "gcloud"])
        self.assertEqual(fresh.token, "tok-gcloud-v2")
        self.assertEqual(get_credentials.cached_token(), fresh)
        self.assertEqual(get_credentials._preferred_source, ("source0", gcloud_rotates))
        self.assertNotIn(("source0", gcloud_rotates), get_credentials._demoted_sources)

    def test_queued_waiter_behind_mid_fetch_invalidation_keeps_rejected_token_uncached(
        self,
    ):
        entered = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        gcloud_n = 0

        def gcloud():
            nonlocal gcloud_n
            gcloud_n += 1
            if gcloud_n == 1:
                return get_credentials.AccessToken(
                    "tok-gcloud-race",
                    get_credentials._utcnow() + datetime.timedelta(minutes=1),
                    "gcloud",
                )
            if gcloud_n == 2:
                entered.set()
                self.assertTrue(release.wait(5))
            return get_credentials.AccessToken(
                "tok-gcloud-race",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def loas():
            raise RuntimeError("loas down")

        self.use_sources(gcloud, loas)
        first = get_credentials.get_access_token()
        res1: list[get_credentials.AccessToken] = []
        res2: list[get_credentials.AccessToken] = []

        t1 = threading.Thread(
            target=lambda: res1.append(get_credentials.get_access_token())
        )
        t1.start()
        self.assertTrue(entered.wait(5))

        self.assertTrue(get_credentials.invalidate(first))
        t2 = threading.Thread(
            target=lambda: res2.append(get_credentials.get_access_token())
        )
        t2.start()
        time.sleep(0.2)  # Let t2 queue on _lock behind t1.
        release.set()
        t1.join(timeout=5)
        t2.join(timeout=5)
        self.assertFalse(t1.is_alive())
        self.assertFalse(t2.is_alive())

        self.assertEqual(res1[0].token, "tok-gcloud-race")
        self.assertEqual(res2[0].token, "tok-gcloud-race")
        self.assertIsNone(get_credentials.cached_token())
        self.assertIsNone(get_credentials._preferred_source)
        self.assertIn(("source0", gcloud), get_credentials._demoted_sources)

    def test_deferred_fresh_token_not_cached_if_invalidated_during_later_source(self):
        entered_a = threading.Event()
        release_a = threading.Event()
        entered_b = threading.Event()
        release_b = threading.Event()
        self.addCleanup(release_a.set)
        self.addCleanup(release_b.set)
        a_calls = 0

        def src_a():
            nonlocal a_calls
            a_calls += 1
            if a_calls == 1:
                return get_credentials.AccessToken(
                    "tok-a-old",
                    get_credentials._utcnow() + datetime.timedelta(minutes=1),
                    "a",
                )
            entered_a.set()
            self.assertTrue(release_a.wait(5))
            return get_credentials.AccessToken(
                "tok-a-fresh",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "a",
            )

        def src_b():
            entered_b.set()
            self.assertTrue(release_b.wait(5))
            raise RuntimeError("b down")

        self.use_sources(src_a, src_b)
        first = get_credentials.get_access_token()
        out: list[get_credentials.AccessToken] = []
        worker = threading.Thread(
            target=lambda: out.append(get_credentials.get_access_token())
        )
        worker.start()
        self.assertTrue(entered_a.wait(5))
        self.assertTrue(get_credentials.invalidate(first))
        release_a.set()

        # src_a returned tok-a-fresh (deferred with same_as_invalidated=False),
        # and src_b is running; invalidate tok-a-fresh before src_b fails.
        self.assertTrue(entered_b.wait(5))
        a_fresh = get_credentials.AccessToken(
            "tok-a-fresh",
            get_credentials._utcnow() + datetime.timedelta(minutes=60),
            "a",
        )
        with get_credentials._cache_lock:
            get_credentials._cached_token = a_fresh
        self.assertTrue(get_credentials.invalidate(a_fresh))
        release_b.set()

        worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(out[0].token, "tok-a-fresh")
        self.assertIsNone(get_credentials.cached_token())

    def test_invalidate_demotes_cached_source_when_different_from_caller_tag(self):
        # 1. Session 1 received shared-tok from adc; a later refresh fell over
        # to gcloud returning shared-tok, making gcloud _cached_token.source
        # and _preferred_source. Invalidating with session 1's token demotes
        # both adc and gcloud so loas is tried first.
        adc_fail = False
        calls = []

        def adc():
            calls.append("adc")
            if adc_fail:
                raise RuntimeError("ADC transient error")
            return get_credentials.AccessToken(
                "shared-tok",
                get_credentials._utcnow() + datetime.timedelta(minutes=1),
                "adc",
            )

        def gcloud():
            calls.append("gcloud")
            return get_credentials.AccessToken(
                "shared-tok",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def loas():
            calls.append("loas")
            return get_credentials.AccessToken(
                "loas-tok",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "loas",
            )

        self.use_sources(adc, gcloud, loas)

        session1_tok = get_credentials.get_access_token()
        self.assertEqual(session1_tok.source, "adc")

        adc_fail = True
        refreshed = get_credentials.get_access_token()
        self.assertEqual((refreshed.source, refreshed.token), ("gcloud", "shared-tok"))
        self.assertEqual(get_credentials._preferred_source, ("source1", gcloud))

        gen_before = get_credentials._invalidation_gen
        self.assertTrue(get_credentials.invalidate(session1_tok))
        self.assertEqual(get_credentials._invalidation_gen, gen_before + 1)
        self.assertIsNone(get_credentials.cached_token())
        self.assertIn(("source0", adc), get_credentials._demoted_sources)
        self.assertIn(("source1", gcloud), get_credentials._demoted_sources)
        self.assertIsNone(get_credentials._preferred_source)

        calls.clear()
        replacement = get_credentials.get_access_token()
        self.assertEqual(calls, ["loas"])
        self.assertEqual((replacement.source, replacement.token), ("loas", "loas-tok"))

        # 2. Pre-populated cache with unmapped cached.source != caller token.source:
        # concurrent mid-fetch invalidation still demotes cached.source via tag match.
        get_credentials._cached_token = None
        get_credentials._preferred_source = None
        get_credentials._demoted_sources.clear()
        get_credentials._source_by_tag.clear()
        get_credentials._recent_invalidations.clear()

        entered_gcloud = threading.Event()
        release_gcloud = threading.Event()
        self.addCleanup(release_gcloud.set)
        calls2 = []

        def gcloud_mid():
            calls2.append("gcloud")
            entered_gcloud.set()
            self.assertTrue(release_gcloud.wait(5))
            return get_credentials.AccessToken(
                "tok-gcloud-fresh",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def loas_mid():
            calls2.append("loas")
            return get_credentials.AccessToken(
                "tok-loas-mid",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "loas",
            )

        self.use_sources(gcloud_mid, loas_mid)
        get_credentials._cached_token = get_credentials.AccessToken(
            "shared-mid-tok",
            get_credentials._utcnow() + datetime.timedelta(minutes=1),
            "gcloud",
        )
        caller_tok = get_credentials.AccessToken(
            "shared-mid-tok",
            get_credentials._utcnow() + datetime.timedelta(minutes=1),
            "adc",
        )

        fetched = {}
        worker = threading.Thread(
            target=lambda: fetched.setdefault(
                "token", get_credentials.get_access_token()
            )
        )
        worker.start()
        self.assertTrue(entered_gcloud.wait(5))
        self.assertTrue(get_credentials.invalidate(caller_tok))
        release_gcloud.set()
        worker.join(timeout=5)
        self.assertFalse(worker.is_alive())

        self.assertEqual(calls2, ["gcloud", "loas"])
        self.assertEqual(fetched["token"].source, "loas")
        self.assertIn(("source0", gcloud_mid), get_credentials._demoted_sources)

    def test_concurrent_invalidate_mid_fetch_falls_through_to_alternative_source(self):
        def run_case(second_gcloud_tok: str) -> None:
            get_credentials._cached_token = None
            get_credentials._preferred_source = None
            get_credentials._demoted_sources.clear()
            get_credentials._source_by_tag.clear()
            get_credentials._recent_invalidations.clear()

            entered_gcloud = threading.Event()
            release_gcloud = threading.Event()
            self.addCleanup(release_gcloud.set)
            calls: list[str] = []

            def gcloud():
                calls.append("gcloud")
                if len(calls) == 1:
                    return get_credentials.AccessToken(
                        "tok-gcloud-1",
                        get_credentials._utcnow() + datetime.timedelta(minutes=1),
                        "gcloud",
                    )
                entered_gcloud.set()
                self.assertTrue(release_gcloud.wait(5))
                return get_credentials.AccessToken(
                    second_gcloud_tok,
                    get_credentials._utcnow() + datetime.timedelta(minutes=60),
                    "gcloud",
                )

            def loas():
                calls.append("loas")
                return get_credentials.AccessToken(
                    "tok-loas-1",
                    get_credentials._utcnow() + datetime.timedelta(minutes=60),
                    "loas",
                )

            self.use_sources(gcloud, loas)

            first = get_credentials.get_access_token()
            self.assertEqual((first.source, first.token), ("gcloud", "tok-gcloud-1"))

            fetched: dict[str, get_credentials.AccessToken] = {}

            def refresh():
                fetched["token"] = get_credentials.get_access_token()

            with self.assertLogs(level="INFO") as logs:
                worker = threading.Thread(target=refresh)
                worker.start()
                self.assertTrue(entered_gcloud.wait(5))
                # Upstream rejects first while the refresh is inside gcloud().
                self.assertTrue(get_credentials.invalidate(first))
                release_gcloud.set()
                worker.join(timeout=5)
                self.assertFalse(worker.is_alive())

            self.assertEqual(calls, ["gcloud", "gcloud", "loas"])
            self.assertEqual(fetched["token"].source, "loas")
            self.assertEqual(fetched["token"].token, "tok-loas-1")
            self.assertEqual(get_credentials._preferred_source, ("source1", loas))
            self.assertIn(("source0", gcloud), get_credentials._demoted_sources)
            self.assertNotIn(("source1", loas), get_credentials._demoted_sources)

            # A retry immediately gets the alternative token from cache.
            calls.clear()
            retry = get_credentials.get_access_token()
            self.assertEqual((retry.source, retry.token), ("loas", "tok-loas-1"))
            self.assertEqual(calls, [])

            output = "\n".join(logs.output)
            self.assertNotIn("tok-gcloud-1", output)
            self.assertNotIn("tok-gcloud-2", output)
            self.assertNotIn("tok-loas-1", output)

        for case, second_gcloud_tok in (
            ("same rejected token", "tok-gcloud-1"),
            ("fresh token from demoted source", "tok-gcloud-2"),
        ):
            with self.subTest(case=case):
                run_case(second_gcloud_tok)

    def test_concurrent_invalidate_mid_fetch_falls_back_when_no_alternative_succeeds(
        self,
    ):
        def run_case(
            second_gcloud_tok: str, with_failing_alt: bool, expect_cached: bool
        ) -> None:
            get_credentials._cached_token = None
            get_credentials._preferred_source = None
            get_credentials._demoted_sources.clear()
            get_credentials._source_by_tag.clear()
            get_credentials._recent_invalidations.clear()

            entered_gcloud = threading.Event()
            release_gcloud = threading.Event()
            self.addCleanup(release_gcloud.set)
            calls: list[str] = []

            def gcloud():
                calls.append("gcloud")
                if len(calls) == 1:
                    return get_credentials.AccessToken(
                        "tok-gcloud-1",
                        get_credentials._utcnow() + datetime.timedelta(minutes=1),
                        "gcloud",
                    )
                entered_gcloud.set()
                self.assertTrue(release_gcloud.wait(5))
                return get_credentials.AccessToken(
                    second_gcloud_tok,
                    get_credentials._utcnow() + datetime.timedelta(minutes=60),
                    "gcloud",
                )

            def failing():
                calls.append("failing")
                raise RuntimeError("loas unavailable")

            if with_failing_alt:
                self.use_sources(gcloud, failing)
            else:
                self.use_sources(gcloud)

            first = get_credentials.get_access_token()
            fetched: dict[str, get_credentials.AccessToken] = {}

            def refresh():
                fetched["token"] = get_credentials.get_access_token()

            worker = threading.Thread(target=refresh)
            worker.start()
            self.assertTrue(entered_gcloud.wait(5))
            self.assertTrue(get_credentials.invalidate(first))
            release_gcloud.set()
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive())

            expected_calls = (
                ["gcloud", "gcloud", "failing"]
                if with_failing_alt
                else ["gcloud", "gcloud"]
            )
            self.assertEqual(calls, expected_calls)
            self.assertEqual(fetched["token"].token, second_gcloud_tok)
            self.assertIsNone(get_credentials._preferred_source)
            self.assertIn(("source0", gcloud), get_credentials._demoted_sources)
            if expect_cached:
                self.assertEqual(get_credentials.cached_token(), fetched["token"])
            else:
                self.assertIsNone(get_credentials.cached_token())

        for case, second_gcloud_tok, with_failing_alt, expect_cached in (
            ("single source same token", "tok-gcloud-1", False, False),
            ("failing alt same token", "tok-gcloud-1", True, False),
            ("single source fresh token", "tok-gcloud-2", False, True),
            ("failing alt fresh token", "tok-gcloud-2", True, True),
        ):
            with self.subTest(case=case):
                run_case(second_gcloud_tok, with_failing_alt, expect_cached)

    def test_concurrent_invalidate_mid_fetch_of_different_source_only_blocks_same_token(
        self,
    ):
        def run_case(gcloud_tok: str, expected_source: str) -> None:
            get_credentials._cached_token = None
            get_credentials._preferred_source = None
            get_credentials._demoted_sources.clear()
            get_credentials._source_by_tag.clear()
            get_credentials._recent_invalidations.clear()

            adc_calls = 0
            entered_gcloud = threading.Event()
            release_gcloud = threading.Event()
            self.addCleanup(release_gcloud.set)
            calls: list[str] = []

            def adc():
                nonlocal adc_calls
                adc_calls += 1
                calls.append("adc")
                if adc_calls == 1:
                    return get_credentials.AccessToken(
                        "tok-adc-1",
                        get_credentials._utcnow() + datetime.timedelta(minutes=1),
                        "adc",
                    )
                raise RuntimeError("ADC restricted")

            def gcloud():
                calls.append("gcloud")
                entered_gcloud.set()
                self.assertTrue(release_gcloud.wait(5))
                return get_credentials.AccessToken(
                    gcloud_tok,
                    get_credentials._utcnow() + datetime.timedelta(minutes=60),
                    "gcloud",
                )

            def loas():
                calls.append("loas")
                return get_credentials.AccessToken(
                    "tok-loas-1",
                    get_credentials._utcnow() + datetime.timedelta(minutes=60),
                    "loas",
                )

            self.use_sources(adc, gcloud, loas)

            first = get_credentials.get_access_token()
            self.assertEqual(first.source, "adc")

            fetched: dict[str, get_credentials.AccessToken] = {}

            def refresh():
                fetched["token"] = get_credentials.get_access_token()

            worker = threading.Thread(target=refresh)
            worker.start()
            self.assertTrue(entered_gcloud.wait(5))
            self.assertTrue(get_credentials.invalidate(first))
            release_gcloud.set()
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive())

            self.assertEqual(fetched["token"].source, expected_source)
            self.assertIn(("source0", adc), get_credentials._demoted_sources)
            if expected_source == "gcloud":
                self.assertEqual(calls, ["adc", "adc", "gcloud"])
                self.assertEqual(get_credentials._preferred_source, ("source1", gcloud))
                self.assertNotIn(("source1", gcloud), get_credentials._demoted_sources)
            else:
                self.assertEqual(calls, ["adc", "adc", "gcloud", "loas"])
                self.assertEqual(get_credentials._preferred_source, ("source2", loas))
                self.assertIn(("source1", gcloud), get_credentials._demoted_sources)

        for case, gcloud_tok, expected_source in (
            ("distinct token keeps winner preferred", "tok-gcloud-1", "gcloud"),
            ("identical rejected token still falls through", "tok-adc-1", "loas"),
        ):
            with self.subTest(case=case):
                run_case(gcloud_tok, expected_source)

    def test_concurrent_invalidate_mid_fetch_matches_unmapped_tag_and_reorders_sources(
        self,
    ):
        # 1. Pre-populated cache (no _source_by_tag entry yet): invalidate()
        # still demotes the matching source tag when fetch() returns.
        entered_gcloud = threading.Event()
        release_gcloud = threading.Event()
        self.addCleanup(release_gcloud.set)
        calls = []

        def gcloud():
            calls.append("gcloud")
            entered_gcloud.set()
            self.assertTrue(release_gcloud.wait(5))
            return get_credentials.AccessToken(
                "tok-gcloud-2",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "gcloud",
            )

        def loas():
            calls.append("loas")
            return get_credentials.AccessToken(
                "tok-loas-1",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "loas",
            )

        self.use_sources(gcloud, loas)
        prepopulated = get_credentials.AccessToken(
            "tok-gcloud-1",
            get_credentials._utcnow() + datetime.timedelta(minutes=1),
            "gcloud",
        )
        get_credentials._cached_token = prepopulated

        fetched = {}
        worker = threading.Thread(
            target=lambda: fetched.setdefault(
                "token", get_credentials.get_access_token()
            )
        )
        worker.start()
        self.assertTrue(entered_gcloud.wait(5))
        self.assertTrue(get_credentials.invalidate(prepopulated))
        release_gcloud.set()
        worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(calls, ["gcloud", "loas"])
        self.assertEqual(fetched["token"].source, "loas")
        self.assertIn(("source0", gcloud), get_credentials._demoted_sources)

        # 2. Demoting an untried source while an earlier source fails moves it
        # behind the remaining non-demoted source within the same refresh.
        get_credentials._cached_token = None
        get_credentials._preferred_source = None
        get_credentials._demoted_sources.clear()
        get_credentials._source_by_tag.clear()
        get_credentials._recent_invalidations.clear()

        entered_first = threading.Event()
        release_first = threading.Event()
        self.addCleanup(release_first.set)
        order_calls = []
        second_calls = 0

        def first():
            order_calls.append("first")
            entered_first.set()
            self.assertTrue(release_first.wait(5))
            raise RuntimeError("first failed")

        def second():
            nonlocal second_calls
            second_calls += 1
            order_calls.append("second")
            return get_credentials.AccessToken(
                f"tok-second-{second_calls}",
                get_credentials._utcnow() + datetime.timedelta(minutes=1),
                "second",
            )

        def third():
            order_calls.append("third")
            return get_credentials.AccessToken(
                "tok-third-1",
                get_credentials._utcnow() + datetime.timedelta(minutes=60),
                "third",
            )

        self.use_sources(first, second, third)
        # Seed _source_by_tag["second"] and set _preferred_source = first.
        second_tok = second()
        get_credentials._cached_token = second_tok
        get_credentials._source_by_tag["second"] = ("source1", second)
        get_credentials._preferred_source = ("source0", first)
        order_calls.clear()

        fetched_order = {}
        worker2 = threading.Thread(
            target=lambda: fetched_order.setdefault(
                "token", get_credentials.get_access_token()
            )
        )
        worker2.start()
        self.assertTrue(entered_first.wait(5))
        self.assertTrue(get_credentials.invalidate(second_tok))
        release_first.set()
        worker2.join(timeout=5)
        self.assertFalse(worker2.is_alive())
        self.assertEqual(order_calls, ["first", "third"])
        self.assertEqual(fetched_order["token"].source, "third")
        self.assertIn(("source1", second), get_credentials._demoted_sources)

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

    def test_adc_credentials_cleared_on_invalidate_and_reloaded(self):
        future = get_credentials._utcnow() + datetime.timedelta(minutes=60)
        acct_a = mock.Mock(token="tok-acct-a", expiry=future)
        acct_b = mock.Mock(token="tok-acct-b", expiry=future)
        default_mock = mock.Mock(
            side_effect=[(acct_a, "proj-a"), (acct_a, "proj-a"), (acct_b, "proj-b")]
        )

        def failing_fallback():
            raise RuntimeError("no gcloud/loas")

        self.use_sources(get_credentials._token_from_adc, failing_fallback)
        with mock.patch.object(get_credentials.google.auth, "default", default_mock):
            first = get_credentials.get_access_token()
            self.assertEqual((first.source, first.token), ("adc", "tok-acct-a"))
            self.assertIs(get_credentials._adc_credentials, acct_a)

            # Invalidating an unrelated (non-cached) token returns False and
            # leaves _adc_credentials intact.
            self.assertFalse(get_credentials.invalidate(_token(60, "adc")))
            self.assertIs(get_credentials._adc_credentials, acct_a)

            # Invalidating the cached ADC token clears _adc_credentials.
            self.assertTrue(get_credentials.invalidate(first))
            self.assertIsNone(get_credentials._adc_credentials)

            # If a retry arrives before the user switches ADC on disk and still
            # gets the same rejected token, _adc_credentials is cleared again
            # instead of remaining wedged on acct_a while _cached_token is None.
            still_stale = get_credentials.get_access_token()
            self.assertEqual(still_stale.token, "tok-acct-a")
            self.assertIsNone(get_credentials.cached_token())
            self.assertIsNone(get_credentials._adc_credentials)
            self.assertEqual(default_mock.call_count, 2)

            # Once the user switches ADC on disk, the next fetch reloads acct_b,
            # commits tok-acct-b, and caches acct_b for subsequent refreshes.
            reloaded = get_credentials.get_access_token()
            self.assertEqual((reloaded.source, reloaded.token), ("adc", "tok-acct-b"))
            self.assertIs(get_credentials._adc_credentials, acct_b)
            self.assertEqual(get_credentials.cached_token(), reloaded)
            self.assertEqual(default_mock.call_count, 3)

            # Subsequent refresh reuses acct_b without re-calling default().
            get_credentials._cached_token = get_credentials.AccessToken(
                "tok-acct-b",
                get_credentials._utcnow() + datetime.timedelta(minutes=1),
                "adc",
            )
            refreshed = get_credentials.get_access_token()
            self.assertEqual(refreshed.token, "tok-acct-b")
            self.assertEqual(default_mock.call_count, 3)
            self.assertEqual(acct_b.refresh.call_count, 2)

        # Invalidating a non-ADC source leaves _adc_credentials intact; if ADC
        # later returns the same rejected token string (cross-source match),
        # _adc_credentials is cleared so future retries reload from disk.
        with get_credentials._cache_lock:
            get_credentials._cached_token = None
            get_credentials._adc_credentials = None
            get_credentials._preferred_source = None
            get_credentials._demoted_sources.clear()
            get_credentials._source_by_tag.clear()
            get_credentials._recent_invalidations.clear()

        shared_creds = mock.Mock(token="shared-gcloud-adc-tok", expiry=future)
        loas_tok = _token(60, "loas")
        with get_credentials._cache_lock:
            get_credentials._adc_credentials = shared_creds
            get_credentials._cached_token = loas_tok
        self.assertTrue(get_credentials.invalidate(loas_tok))
        self.assertIs(get_credentials._adc_credentials, shared_creds)

        with get_credentials._cache_lock:
            get_credentials._adc_credentials = None
            get_credentials._recent_invalidations.clear()

        gcloud_shared = get_credentials.AccessToken(
            "shared-gcloud-adc-tok", future, "gcloud"
        )
        self.use_sources(lambda: gcloud_shared, get_credentials._token_from_adc)
        with mock.patch.object(
            get_credentials.google.auth,
            "default",
            return_value=(shared_creds, "proj-a"),
        ):
            tok_g = get_credentials.get_access_token()
            self.assertEqual(tok_g.source, "gcloud")
            self.assertTrue(get_credentials.invalidate(tok_g))
            retried = get_credentials.get_access_token()
            self.assertEqual(retried.token, "shared-gcloud-adc-tok")
            self.assertIsNone(get_credentials._adc_credentials)

    def test_adc_credentials_cleared_on_refresh_or_validation_failure(self):
        future = get_credentials._utcnow() + datetime.timedelta(minutes=60)
        revoked_creds = mock.Mock(token="tok-old", expiry=future)
        revoked_creds.refresh.side_effect = [
            None,
            RuntimeError("RefreshError: Token has been expired or revoked."),
        ]
        fresh_creds = mock.Mock(token="tok-reauthed", expiry=future)
        default_mock = mock.Mock(side_effect=[(revoked_creds, "p"), (fresh_creds, "p")])

        self.use_sources(get_credentials._token_from_adc)
        with mock.patch.object(get_credentials.google.auth, "default", default_mock):
            tok1 = get_credentials.get_access_token()
            self.assertEqual(tok1.token, "tok-old")
            self.assertIs(get_credentials._adc_credentials, revoked_creds)

            # Expire cache so next fetch refreshes and fails.
            get_credentials._cached_token = get_credentials.AccessToken(
                "tok-old",
                get_credentials._utcnow() - datetime.timedelta(minutes=1),
                "adc",
            )
            with self.assertRaisesRegex(RuntimeError, "revoked"):
                get_credentials.get_access_token()
            self.assertIsNone(get_credentials._adc_credentials)

            # Next fetch reloads via google.auth.default() and succeeds.
            tok2 = get_credentials.get_access_token()
            self.assertEqual(tok2.token, "tok-reauthed")
            self.assertIs(get_credentials._adc_credentials, fresh_creds)
            self.assertEqual(default_mock.call_count, 2)

            # Cold-start refresh failure never caches the broken credentials.
            with get_credentials._cache_lock:
                get_credentials._adc_credentials = None
            broken_cold = mock.Mock(token="tok-bad", expiry=future)
            broken_cold.refresh.side_effect = RuntimeError("cold refresh failed")
            with mock.patch.object(
                get_credentials.google.auth,
                "default",
                return_value=(broken_cold, "p"),
            ):
                with self.assertRaisesRegex(RuntimeError, "cold refresh failed"):
                    get_credentials._token_from_adc()
            self.assertIsNone(get_credentials._adc_credentials)

    def test_concurrent_invalidate_during_adc_fetch_does_not_recache_stale_credentials(
        self,
    ):
        future = get_credentials._utcnow() + datetime.timedelta(minutes=60)

        # Case 1: Cold load (loaded=True) races with concurrent invalidate().
        entered_cold = threading.Event()
        release_cold = threading.Event()
        self.addCleanup(release_cold.set)

        stale_cold = mock.Mock(token="tok-stale-cold", expiry=future)

        def slow_cold_refresh(_req):
            entered_cold.set()
            self.assertTrue(release_cold.wait(5))

        stale_cold.refresh.side_effect = slow_cold_refresh
        fresh_cold = mock.Mock(token="tok-fresh-cold", expiry=future)
        default_cold = mock.Mock(side_effect=[(stale_cold, "p"), (fresh_cold, "p")])

        old_tok = get_credentials.AccessToken(
            "tok-prev-cold",
            get_credentials._utcnow() + datetime.timedelta(minutes=1),
            "adc",
        )
        with get_credentials._cache_lock:
            get_credentials._cached_token = old_tok
            get_credentials._adc_credentials = None

        self.use_sources(get_credentials._token_from_adc)
        with mock.patch.object(get_credentials.google.auth, "default", default_cold):
            out_cold: list[get_credentials.AccessToken] = []
            worker = threading.Thread(
                target=lambda: out_cold.append(get_credentials.get_access_token())
            )
            worker.start()
            self.assertTrue(entered_cold.wait(5))
            self.assertTrue(get_credentials.invalidate(old_tok))
            release_cold.set()
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(out_cold[0].token, "tok-stale-cold")
            self.assertIsNone(get_credentials._adc_credentials)

            # Next fetch reloads fresh_cold from google.auth.default().
            with get_credentials._cache_lock:
                get_credentials._cached_token = None
            reloaded = get_credentials.get_access_token()
            self.assertEqual(reloaded.token, "tok-fresh-cold")
            self.assertIs(get_credentials._adc_credentials, fresh_cold)
            self.assertEqual(default_cold.call_count, 2)

        # Case 1b: Direct _token_from_adc() cold load racing with invalidate()
        # does not store stale credentials via its own generation guard.
        entered_direct = threading.Event()
        release_direct = threading.Event()
        self.addCleanup(release_direct.set)
        stale_direct = mock.Mock(token="tok-stale-direct", expiry=future)

        def slow_direct_refresh(_req):
            entered_direct.set()
            self.assertTrue(release_direct.wait(5))

        stale_direct.refresh.side_effect = slow_direct_refresh
        direct_old_tok = get_credentials.AccessToken("tok-direct-old", future, "adc")
        with get_credentials._cache_lock:
            get_credentials._cached_token = direct_old_tok
            get_credentials._adc_credentials = None
        with mock.patch.object(
            get_credentials.google.auth,
            "default",
            return_value=(stale_direct, "p"),
        ):
            direct_out: list[get_credentials.AccessToken] = []
            direct_worker = threading.Thread(
                target=lambda: direct_out.append(get_credentials._token_from_adc())
            )
            direct_worker.start()
            self.assertTrue(entered_direct.wait(5))
            self.assertTrue(get_credentials.invalidate(direct_old_tok))
            release_direct.set()
            direct_worker.join(timeout=5)
            self.assertFalse(direct_worker.is_alive())
            self.assertEqual(direct_out[0].token, "tok-stale-direct")
            self.assertIsNone(get_credentials._adc_credentials)

        # Case 2: Warm refresh (loaded=False) races with concurrent invalidate().
        with get_credentials._cache_lock:
            get_credentials._cached_token = None
            get_credentials._adc_credentials = None
            get_credentials._preferred_source = None
            get_credentials._demoted_sources.clear()
            get_credentials._source_by_tag.clear()
            get_credentials._recent_invalidations.clear()

        entered_warm = threading.Event()
        release_warm = threading.Event()
        self.addCleanup(release_warm.set)

        warm_calls = 0
        stale_warm = mock.Mock(token="tok-stale-warm", expiry=future)

        def warm_refresh(_req):
            nonlocal warm_calls
            warm_calls += 1
            if warm_calls == 2:
                entered_warm.set()
                self.assertTrue(release_warm.wait(5))

        stale_warm.refresh.side_effect = warm_refresh
        fresh_warm = mock.Mock(token="tok-fresh-warm", expiry=future)
        default_warm = mock.Mock(side_effect=[(stale_warm, "p"), (fresh_warm, "p")])

        with mock.patch.object(get_credentials.google.auth, "default", default_warm):
            first = get_credentials.get_access_token()
            self.assertIs(get_credentials._adc_credentials, stale_warm)
            expiring = get_credentials.AccessToken(
                first.token,
                get_credentials._utcnow() + datetime.timedelta(minutes=1),
                "adc",
            )
            with get_credentials._cache_lock:
                get_credentials._cached_token = expiring

            out_warm: list[get_credentials.AccessToken] = []
            worker2 = threading.Thread(
                target=lambda: out_warm.append(get_credentials.get_access_token())
            )
            worker2.start()
            self.assertTrue(entered_warm.wait(5))
            self.assertTrue(get_credentials.invalidate(expiring))
            self.assertIsNone(get_credentials._adc_credentials)
            release_warm.set()
            worker2.join(timeout=5)
            self.assertFalse(worker2.is_alive())
            self.assertEqual(out_warm[0].token, "tok-stale-warm")
            self.assertIsNone(get_credentials._adc_credentials)

            reloaded2 = get_credentials.get_access_token()
            self.assertEqual(reloaded2.token, "tok-fresh-warm")
            self.assertIs(get_credentials._adc_credentials, fresh_warm)
            self.assertEqual(default_warm.call_count, 2)

        # Case 3: Failure on an older credentials object does not clear a newer
        # _adc_credentials replacement (identity check).
        older = mock.Mock(token="tok-older", expiry=future)
        newer = mock.Mock(token="tok-newer", expiry=future)

        def fail_after_swap(_req):
            with get_credentials._cache_lock:
                get_credentials._adc_credentials = newer
            raise RuntimeError("older failed")

        older.refresh.side_effect = fail_after_swap
        with get_credentials._cache_lock:
            get_credentials._adc_credentials = older
        with self.assertRaisesRegex(RuntimeError, "older failed"):
            get_credentials._token_from_adc()
        self.assertIs(get_credentials._adc_credentials, newer)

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

    def test_gcloud_token_closes_stdin_and_parses_expiry(self):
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
            mock.patch.object(
                get_credentials.subprocess, "run", return_value=completed
            ) as run_mock,
        ):
            token = get_credentials._token_from_gcloud()
        self.assertEqual((token.token, token.source), ("gcloud-tok", "gcloud"))
        self.assertEqual(
            token.expiry, datetime.datetime(2030, 1, 1, tzinfo=datetime.timezone.utc)
        )
        self.assertEqual(run_mock.call_args.kwargs.get("stdin"), subprocess.DEVNULL)
        self.assertTrue(run_mock.call_args.kwargs.get("capture_output"))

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
            mock.patch.object(
                get_credentials.subprocess, "run", return_value=completed
            ),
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

    def test_as_utc_and_sources_fall_back_on_extreme_offset_overflow(self):
        fixed_now = datetime.datetime(
            2030, 6, 1, 12, 0, 0, tzinfo=datetime.timezone.utc
        )
        expected = fixed_now + get_credentials._ASSUMED_LIFETIME
        overflow_cases = (
            ("above maxyear", "9999-12-31T23:59:59-12:00"),
            ("below minyear", "0001-01-01T00:00:00+12:00"),
        )
        with mock.patch.object(get_credentials, "_utcnow", return_value=fixed_now):
            for label, iso_value in overflow_cases:
                with self.subTest(case=label):
                    extreme = datetime.datetime.fromisoformat(iso_value)
                    got = get_credentials._as_utc(extreme)
                    self.assertEqual(got, expected)
                    self.assertEqual(got.tzinfo, datetime.timezone.utc)

                    payload = json.dumps(
                        {
                            "token": "gcloud-overflow-tok",
                            "expiry": {"datetime": iso_value},
                        }
                    )
                    completed = subprocess.CompletedProcess(
                        args=["gcloud"], returncode=0, stdout=payload, stderr=""
                    )
                    with (
                        mock.patch.object(
                            get_credentials.shutil,
                            "which",
                            return_value="/usr/bin/gcloud",
                        ),
                        mock.patch.object(
                            get_credentials.subprocess, "run", return_value=completed
                        ),
                    ):
                        gcloud_token = get_credentials._token_from_gcloud()
                    self.assertEqual(gcloud_token.token, "gcloud-overflow-tok")
                    self.assertEqual(gcloud_token.expiry, expected)

                    adc = mock.Mock(token="adc-overflow-tok", expiry=extreme)
                    with mock.patch.object(get_credentials, "_adc_credentials", adc):
                        adc_token = get_credentials._token_from_adc()
                    self.assertEqual(adc_token.token, "adc-overflow-tok")
                    self.assertEqual(adc_token.expiry, expected)

    def test_gcloud_stdin_closed_prevents_interactive_hang(self):
        # A real child that reads stdin gets EOF immediately instead of waiting
        # for the 30 s timeout when stdin is wired to DEVNULL.
        with tempfile.TemporaryDirectory() as bin_dir:
            gcloud = os.path.join(bin_dir, "gcloud")
            with open(gcloud, "w") as f:
                f.write(
                    "#!/bin/sh\n"
                    "if read -r _line; then\n"
                    "  echo 'unexpected stdin' >&2\n"
                    "  exit 1\n"
                    "fi\n"
                    'printf \'{"token": "eof-gcloud-tok"}\'\n'
                )
            os.chmod(gcloud, 0o755)
            with mock.patch.dict(os.environ, {"PATH": bin_dir}):
                token = get_credentials._token_from_gcloud()
        self.assertEqual((token.token, token.source), ("eof-gcloud-tok", "gcloud"))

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
                        get_credentials.subprocess, "run", return_value=completed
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
                        get_credentials.subprocess, "run", return_value=completed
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
            mock.patch.object(
                get_credentials.subprocess, "run", return_value=completed
            ),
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
                        get_credentials.subprocess, "run", return_value=completed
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
                        get_credentials.subprocess, "run", return_value=completed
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
                        get_credentials.subprocess, "run", return_value=completed
                    ),
                ):
                    self.use_sources(get_credentials._token_from_gcloud)
                    with self.assertRaises(RuntimeError):
                        get_credentials.get_access_token()
                self.assertIsNone(get_credentials._cached_token)

    def test_loas_token_closes_stdin_and_captures_stderr_on_failure(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            helper = os.path.join(tmpdir, "common_bag_ws_proxy.par")
            with open(helper, "w") as f:
                f.write(
                    "#!/bin/sh\n"
                    "if read -r _line; then\n"
                    "  echo 'unexpected stdin' >&2\n"
                    "  exit 1\n"
                    "fi\n"
                    "echo 'noisy banner'\n"
                    "echo 'loas-tok'\n"
                )
            os.chmod(helper, 0o755)
            with mock.patch.object(get_credentials, "_PROXY_PAR", helper):
                token = get_credentials._token_from_loas()
            self.assertEqual((token.token, token.source), ("loas-tok", "loas"))

            # On failure, stderr is captured into the RuntimeError instead of
            # leaking directly to the server's terminal.
            with open(helper, "w") as f:
                f.write(
                    "#!/bin/sh\n"
                    "echo 'first warning' >&2\n"
                    "echo 'gcert required' >&2\n"
                    "exit 2\n"
                )
            os.chmod(helper, 0o755)
            with mock.patch.object(get_credentials, "_PROXY_PAR", helper):
                with self.assertRaisesRegex(RuntimeError, "^gcert required$"):
                    get_credentials._token_from_loas()

            # Non-zero exit with empty stderr falls back to the exit code.
            with open(helper, "w") as f:
                f.write("#!/bin/sh\nexit 3\n")
            os.chmod(helper, 0o755)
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
        get_credentials._preferred_source = None
        get_credentials._demoted_sources.clear()
        get_credentials._source_by_tag.clear()
        get_credentials._recent_invalidations.clear()
        self.addCleanup(setattr, get_credentials, "_cached_token", None)
        self.addCleanup(setattr, get_credentials, "_preferred_source", None)
        self.addCleanup(get_credentials._demoted_sources.clear)
        self.addCleanup(get_credentials._source_by_tag.clear)
        self.addCleanup(get_credentials._recent_invalidations.clear)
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
            mock.patch.object(get_credentials, "_SOURCES", (("source", fetch),))
        )
        # Join worker threads before unpatching _SOURCES so a late worker can't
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
