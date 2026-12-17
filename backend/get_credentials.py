"""OAuth access tokens for the upstream Live API connection.

Token sources are tried in order:

1. Application Default Credentials through google-auth.
2. The gcloud CLI's ADC token. On machines that enforce certificate-based
   access, google-auth's own refresh is rejected ("Account restricted") while
   gcloud refreshes through its mTLS token endpoint and still works.
3. The LOAS helper (common_bag_ws_proxy.par), if present next to this file.

The token is cached and shared by every session until shortly before it
expires, so opening a session doesn't cost a token fetch.
"""

import asyncio
import collections
from collections.abc import Callable
import concurrent.futures
import contextlib
import contextvars
import dataclasses
import datetime
import json
import os
import shutil
import subprocess
import threading

from absl import logging
import google.auth
import google.auth.credentials
import google.auth.transport.requests

_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
_PROXY_PAR = os.path.join(_BASE_DIR, "common_bag_ws_proxy.par")
_SCOPES = ("https://www.googleapis.com/auth/cloud-platform",)

# A cached token is reused until it is this close to expiring.
_EXPIRY_MARGIN = datetime.timedelta(minutes=2)
# If refreshing it fails, it is still handed out while it has this long left:
# the upstream only checks the token at the handshake.
_MIN_REMAINING = datetime.timedelta(seconds=30)
# Lifetime assumed when a source doesn't report one.
_ASSUMED_LIFETIME = datetime.timedelta(minutes=30)
# Callers give up on a token after this many seconds, including the wait for
# another caller's fetch. With the upstream handshake's 10 s this stays under
# the browser's 30 s setup timeout.
FETCH_TIMEOUT_S = 15
# Per HTTP request of an ADC refresh; google-auth's default is 120 s, all of
# it spent holding _lock while every new session waits.
ADC_REQUEST_TIMEOUT_S = 10

# Threads for fetch_access_token(). A stuck source holds one for up to 30 s
# (gcloud) and every waiter one for up to FETCH_TIMEOUT_S; in the default
# executor they would delay /api/control's simulator setup. One fetch runs at
# a time (_lock), so a few threads are enough; calls queued behind them fall
# back at their deadline like the waiters do.
_EXECUTOR = concurrent.futures.ThreadPoolExecutor(
    max_workers=4, thread_name_prefix="token"
)


@dataclasses.dataclass(frozen=True)
class AccessToken:
    token: str
    expiry: datetime.datetime  # Timezone-aware UTC.
    source: str


_lock = threading.Lock()
_cached_token: AccessToken | None = None
# Guards writes to _cached_token, _adc_credentials, and source-invalidation
# state, which invalidate() updates from the event loop while a fetch may hold
# _lock for many seconds.
_cache_lock = threading.Lock()
# Failed fetches so far, and the last one's error. Callers that waited on _lock
# while a fetch failed get its error instead of each trying every source again.
_failed_fetches = 0
_last_failure = ""
_adc_credentials: google.auth.credentials.Credentials | None = None
# Monotonic generation bumped whenever _adc_credentials is cleared under
# _cache_lock, so an in-flight _token_from_adc() cannot re-store credentials
# loaded before a concurrent invalidate().
_adc_credentials_gen = 0
_SourceEntry = tuple[str, Callable[[], AccessToken]]
# Last source that succeeded; tried first on future refreshes so environments
# that rely on a fallback (e.g. LOAS helper when ADC/gcloud are restricted)
# don't spend ~12 s retrying failing earlier sources against FETCH_TIMEOUT_S.
_preferred_source: _SourceEntry | None = None
# Sources whose token was rejected by upstream (invalidate()); tried after
# other sources so a token valid only for one environment (e.g. gcloud ADC on
# staging) falls through to another working source (e.g. LOAS) instead of
# looping on the same rejected source.
_demoted_sources: set[_SourceEntry] = set()
_source_by_tag: dict[str, _SourceEntry] = {}
# Monotonic generation and bounded log of successful invalidate() calls under
# _cache_lock so get_access_token() can skip recently invalidated token values
# across sources/calls and tell if an in-flight fetch()'s source was rejected
# while fetch() was running.
_invalidation_gen = 0
_InvalidationEntry = tuple[int, str, tuple[tuple[str, _SourceEntry | None], ...]]
_recent_invalidations: collections.deque[_InvalidationEntry] = collections.deque(
    maxlen=16
)


def _utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


def _as_utc(expiry: datetime.datetime | None) -> datetime.datetime:
    if expiry is None:
        return _utcnow() + _ASSUMED_LIFETIME
    if expiry.tzinfo is None or expiry.utcoffset() is None:
        return expiry.replace(tzinfo=datetime.timezone.utc)
    try:
        return expiry.astimezone(datetime.timezone.utc)
    except OverflowError:
        return _utcnow() + _ASSUMED_LIFETIME


class _TimedRequest(google.auth.transport.requests.Request):
    """A google-auth transport whose default timeout is ADC_REQUEST_TIMEOUT_S."""

    def __call__(
        self,
        url,
        method="GET",
        body=None,
        headers=None,
        timeout=ADC_REQUEST_TIMEOUT_S,
        **kwargs,
    ):
        return super().__call__(url, method, body, headers, timeout, **kwargs)


def _validate_token(raw: object, source: str) -> str:
    """Validates and trims a bearer token from a credential source.

    Rejects non-strings, empty/whitespace-only values, and any character outside
    printable non-whitespace ASCII (0x21-0x7E) so embedded whitespace, control
    characters, or non-ASCII bytes can't corrupt the Authorization header.
    """
    if not isinstance(raw, str):
        raise RuntimeError(f"{source} returned no token")
    token = raw.strip(" \t\r\n")
    if not token:
        raise RuntimeError(f"{source} returned no token")
    if any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in token):
        raise RuntimeError(f"{source} returned a malformed token")
    return token


def _clear_adc_credentials_locked(
    expected: google.auth.credentials.Credentials | None = None,
) -> None:
    """Clears cached ADC credentials (caller must hold _cache_lock).

    When expected is provided, only clears if _adc_credentials is still that
    same object. Always bumps _adc_credentials_gen when clearing (or when
    clearing unconditionally) so an in-flight _token_from_adc() cannot cache
    credentials loaded before the invalidation.
    """
    global _adc_credentials, _adc_credentials_gen
    if expected is None or _adc_credentials is expected:
        _adc_credentials = None
        _adc_credentials_gen += 1


def _token_from_adc() -> AccessToken:
    global _adc_credentials
    with _cache_lock:
        credentials = _adc_credentials
        adc_gen = _adc_credentials_gen
    loaded = credentials is None
    if credentials is None:
        credentials, _ = google.auth.default(scopes=list(_SCOPES))
    try:
        # Only called when the cache is stale, so always refresh.
        credentials.refresh(_TimedRequest())
        token = _validate_token(credentials.token, "ADC refresh")
        expiry = _as_utc(credentials.expiry)
    except Exception:
        if not loaded:
            with _cache_lock:
                _clear_adc_credentials_locked(expected=credentials)
        raise
    if loaded:
        with _cache_lock:
            if _adc_credentials_gen == adc_gen and _adc_credentials is None:
                _adc_credentials = credentials
    return AccessToken(token, expiry, "adc")


def _token_from_gcloud() -> AccessToken:
    gcloud = shutil.which("gcloud")
    if not gcloud:
        raise RuntimeError("gcloud CLI not found on PATH")
    result = subprocess.run(
        [gcloud, "auth", "application-default", "print-access-token", "--format=json"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if result.returncode != 0:
        stderr = result.stderr.strip().splitlines()
        raise RuntimeError(stderr[-1] if stderr else f"exit code {result.returncode}")
    data = json.loads(result.stdout)
    if not isinstance(data, dict):
        raise RuntimeError("gcloud returned unexpected JSON")
    token = _validate_token(data.get("token"), "gcloud")
    expiry = None
    try:
        expiry = datetime.datetime.fromisoformat(data["expiry"]["datetime"])
    except (KeyError, TypeError, ValueError):
        pass
    return AccessToken(token, _as_utc(expiry), "gcloud")


def _token_from_loas() -> AccessToken:
    if not os.path.exists(_PROXY_PAR):
        raise RuntimeError(f"helper not found at {_PROXY_PAR}")
    result = subprocess.run(
        [_PROXY_PAR, "--print_oauth_token"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=15.0,
        check=False,
    )
    if result.returncode != 0:
        stderr = result.stderr.strip().splitlines()
        raise RuntimeError(stderr[-1] if stderr else f"exit code {result.returncode}")
    out = result.stdout.replace("\r\n", "\n").strip(" \t\n")
    raw_token = out.split("\n")[-1] if out else ""
    token = _validate_token(raw_token, "LOAS helper")
    return AccessToken(token, _utcnow() + datetime.timedelta(minutes=50), "loas")


_SOURCES = (
    ("Application Default Credentials", _token_from_adc),
    ("gcloud CLI", _token_from_gcloud),
    ("LOAS helper", _token_from_loas),
)


def _fallback_token(error: str) -> AccessToken:
    """Returns the cached token if it is still usable, else raises error."""
    token = _cached_token
    if token is None:
        raise RuntimeError(error)
    remaining = token.expiry - _utcnow()
    if remaining <= _MIN_REMAINING:
        raise RuntimeError(error)
    logging.warning(
        "Reusing the cached token from %s, which expires in %d s: %s",
        token.source,
        remaining.total_seconds(),
        error,
    )
    return token


def _fresh_cached_token() -> AccessToken | None:
    token = _cached_token
    if token and token.expiry - _utcnow() > _EXPIRY_MARGIN:
        return token
    return None


def _timeout_error() -> str:
    return f"Timed out after {FETCH_TIMEOUT_S} s waiting for an access token"


def _ordered_sources_locked(
    sources: tuple[_SourceEntry, ...] | None = None,
) -> tuple[_SourceEntry, ...]:
    """Returns sources with the last working source first and rejected ones last."""
    first: list[_SourceEntry] = []
    middle: list[_SourceEntry] = []
    last: list[_SourceEntry] = []
    for source in _SOURCES if sources is None else sources:
        if source in _demoted_sources:
            last.append(source)
        elif source == _preferred_source:
            first.append(source)
        else:
            middle.append(source)
    return tuple(first + middle + last)


def _ordered_sources() -> tuple[_SourceEntry, ...]:
    """Returns _SOURCES with the last working source first and rejected ones last."""
    with _cache_lock:
        return _ordered_sources_locked()


def _next_source(
    sources: tuple[_SourceEntry, ...],
    tried: set[_SourceEntry],
) -> tuple[_SourceEntry | None, int]:
    """Returns the highest-priority untried source and current invalidation gen."""
    with _cache_lock:
        for source in _ordered_sources_locked(sources):
            if source not in tried:
                return source, _invalidation_gen
        return None, _invalidation_gen


def _invalidations_since_locked(
    gen: int,
) -> tuple[list[_InvalidationEntry], bool]:
    """Returns invalidation entries after gen and whether any were evicted."""
    recent = [entry for entry in _recent_invalidations if entry[0] > gen]
    overflowed = _invalidation_gen - gen > len(recent)
    return recent, overflowed


def _token_recently_invalidated_locked(token_value: str) -> bool:
    """Returns whether token_value matches any entry in _recent_invalidations."""
    return any(tok == token_value for _, tok, _ in _recent_invalidations)


def get_access_token() -> AccessToken:
    """Returns a cached or freshly fetched token. Blocks; call off the event loop."""
    global _cached_token, _failed_fetches, _last_failure, _preferred_source
    failed_before = _failed_fetches
    # Waiting threads would otherwise pile up behind a stuck fetch.
    if not _lock.acquire(timeout=FETCH_TIMEOUT_S):
        return _fallback_token(_timeout_error())
    try:
        if token := _fresh_cached_token():
            return token
        # A fetch failed while this call waited. The sources' timeouts (30 s
        # for gcloud) would otherwise add up per queued session.
        if _failed_fetches != failed_before:
            return _fallback_token(_last_failure)
        sources = _SOURCES
        with _cache_lock:
            gen_start = _invalidation_gen
        errors: list[str] = []
        tried: set[_SourceEntry] = set()
        # A token whose source was invalidated during fetch() or whose value
        # was recently invalidated; kept only as a last resort if every other
        # source fails.
        deferred: tuple[_SourceEntry, AccessToken, bool] | None = None
        while True:
            source_entry, gen_before = _next_source(sources, tried)
            if source_entry is None:
                break
            tried.add(source_entry)
            name, fetch = source_entry
            try:
                token = fetch()
            except Exception as e:  # Each source fails in its own way.
                errors.append(f"{name}: {type(e).__name__}: {e}")
                continue
            with _cache_lock:
                _source_by_tag[token.source] = source_entry
                _, overflowed_since_start = _invalidations_since_locked(gen_start)
                same_as_invalidated = (
                    overflowed_since_start
                    or _token_recently_invalidated_locked(token.token)
                )
                recent_during_fetch, overflowed_during_fetch = (
                    _invalidations_since_locked(gen_before)
                )
                source_invalidated = overflowed_during_fetch or any(
                    src == source_entry
                    or ((src is None or src not in sources) and tag == token.source)
                    for _, _, entry_sources in recent_during_fetch
                    for tag, src in entry_sources
                )
                if source_invalidated or same_as_invalidated:
                    _demoted_sources.add(source_entry)
                    if _preferred_source == source_entry:
                        _preferred_source = None
                    if token.source == "adc" or source_entry[1] is _token_from_adc:
                        _clear_adc_credentials_locked()
                    committed = False
                else:
                    _cached_token = token
                    _preferred_source = source_entry
                    _demoted_sources.discard(source_entry)
                    committed = True
            if committed:
                if errors:
                    logging.info("Skipped token sources: %s", "; ".join(errors))
                logging.info(
                    "Fetched access token from %s, expires %s",
                    name,
                    token.expiry.isoformat(),
                )
                return token
            if source_invalidated:
                logging.info(
                    "Access token from %s was invalidated during fetch; "
                    "keeping source demoted",
                    name,
                )
            else:
                logging.info(
                    "Access token from %s matches a recently invalidated token; "
                    "keeping source demoted",
                    name,
                )
            if deferred is None or (deferred[2] and not same_as_invalidated):
                deferred = (source_entry, token, same_as_invalidated)
        if deferred is not None:
            deferred_source, deferred_token, same_as_invalidated = deferred
            if errors:
                logging.info("Skipped token sources: %s", "; ".join(errors))
            with _cache_lock:
                _, overflowed_since_start = _invalidations_since_locked(gen_start)
                still_rejected = (
                    same_as_invalidated
                    or overflowed_since_start
                    or _token_recently_invalidated_locked(deferred_token.token)
                )
                if not still_rejected:
                    _cached_token = deferred_token
            logging.info(
                "Fetched access token from %s, expires %s",
                deferred_source[0],
                deferred_token.expiry.isoformat(),
            )
            return deferred_token
        _last_failure = "No access token available. " + " | ".join(errors)
        _failed_fetches += 1
        return _fallback_token(_last_failure)
    finally:
        _lock.release()


def cached_token() -> AccessToken | None:
    """Returns the currently cached token without fetching, or None."""
    return _cached_token


def invalidate(token: AccessToken) -> bool:
    """Drops token from the cache if it is still cached; True if it was.

    For a token the upstream rejected (revoked, or the ADC account changed, or
    a source whose lifetime was assumed): kept, it would fail every session
    until it expires. Also demotes that token's source (and the cached token's
    source, if a different source refreshed the same token value) so the next
    fetch tries any alternative source before retrying a rejected one, and
    clears cached ADC credentials when ADC was invalidated so the next ADC
    attempt reloads them via google.auth.default(). A token another caller
    already replaced stays replaced.
    """
    global _cached_token, _preferred_source, _invalidation_gen
    with _cache_lock:
        cached = _cached_token
        if cached is None or cached.token != token.token:
            return False
        _cached_token = None
        tags = (
            (token.source,)
            if cached.source == token.source
            else (token.source, cached.source)
        )
        rejected_sources: list[tuple[str, _SourceEntry | None]] = []
        for tag in tags:
            rejected_source = _source_by_tag.get(tag)
            rejected_sources.append((tag, rejected_source))
            if rejected_source is not None:
                _demoted_sources.add(rejected_source)
                if _preferred_source == rejected_source:
                    _preferred_source = None
        if "adc" in tags or any(
            src is not None and src[1] is _token_from_adc for _, src in rejected_sources
        ):
            _clear_adc_credentials_locked()
        _invalidation_gen += 1
        _recent_invalidations.append(
            (_invalidation_gen, token.token, tuple(rejected_sources))
        )
        return True


async def fetch_access_token(*, bounded: bool = True) -> AccessToken:
    """get_access_token() for the event loop, run on the token threads.

    A fresh cached token is returned without a thread. If bounded and no token
    arrives within FETCH_TIMEOUT_S, a still-usable cached token is returned,
    else it raises. The fetch itself can't be interrupted; if it finishes late,
    it caches the token for the next session.
    """
    if token := _fresh_cached_token():
        return token
    future = asyncio.get_running_loop().run_in_executor(_EXECUTOR, get_access_token)
    try:
        return await asyncio.wait_for(future, FETCH_TIMEOUT_S if bounded else None)
    except TimeoutError:
        return _fallback_token(_timeout_error())


@dataclasses.dataclass
class _TokenCapture:
    token: AccessToken | None = None


# Records the AccessToken actually used by a ChainCredentials consumer inside a
# track_credentials_token() block. A ContextVar keeps concurrent simulator calls
# isolated, and asyncio.to_thread() copies the context into refresh threads.
_token_capture: contextvars.ContextVar[_TokenCapture | None] = contextvars.ContextVar(
    "get_credentials_token_capture", default=None
)


@contextlib.contextmanager
def track_credentials_token():
    """Tracks the AccessToken last refreshed or read from ChainCredentials."""
    capture = _TokenCapture()
    reset = _token_capture.set(capture)
    try:
        yield capture
    finally:
        _token_capture.reset(reset)


class ChainCredentials(google.auth.credentials.Credentials):
    """google-auth credentials backed by get_access_token(), for the genai client.

    The genai client caches one instance for the process and checks `expired`
    (and `token`) before each request. Keeping `expired` and `token_state` tied
    to the shared cache and `_EXPIRY_MARGIN` lets `invalidate()` — from a Live
    API 1008/401 or a simulator 401 — force the next request to refresh instead
    of re-sending the rejected token, and avoids redundant refreshes in the
    window between google-auth's 3m45s REFRESH_THRESHOLD and `_EXPIRY_MARGIN`.
    """

    def __init__(self) -> None:
        self._token_pair: tuple[str | None, AccessToken | None] = (None, None)
        super().__init__()

    @property
    def token(self) -> str | None:
        raw_token, access_token = self._token_pair
        if access_token is not None:
            if (capture := _token_capture.get()) is not None:
                capture.token = access_token
        return raw_token

    @token.setter
    def token(self, value: str | None) -> None:
        _, access_token = self._token_pair
        if access_token is None or access_token.token != value:
            access_token = None
        self._token_pair = (value, access_token)

    def _stale_in_cache(self) -> bool:
        raw_token, _ = self._token_pair
        if raw_token is None:
            return True
        cached = _cached_token
        return cached is None or cached.token != raw_token

    @property
    def expired(self) -> bool:
        return self.token_state != google.auth.credentials.TokenState.FRESH

    @property
    def token_state(self):
        if self._stale_in_cache():
            return google.auth.credentials.TokenState.INVALID
        if self.expiry is None:
            return google.auth.credentials.TokenState.FRESH
        remaining = _as_utc(self.expiry) - _utcnow()
        if remaining <= datetime.timedelta(0):
            return google.auth.credentials.TokenState.INVALID
        if remaining <= _EXPIRY_MARGIN:
            return google.auth.credentials.TokenState.STALE
        return google.auth.credentials.TokenState.FRESH

    def refresh(self, request) -> None:
        del request  # Unused; get_access_token() picks its own transport.
        token = get_access_token()
        # google-auth compares expiry against naive UTC datetimes.
        self.expiry = token.expiry.astimezone(datetime.timezone.utc).replace(
            tzinfo=None
        )
        self._token_pair = (token.token, token)
        if (capture := _token_capture.get()) is not None:
            capture.token = token
