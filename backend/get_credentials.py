"""OAuth access tokens for the upstream Live API connection.

Token sources are tried in order:

1. Application Default Credentials through google-auth.
2. The gcloud CLI's ADC token. On machines that enforce certificate-based
   access, google-auth's own refresh is rejected ("Account restricted") while
   gcloud refreshes through its mTLS token endpoint and still works.
3. The LOAS helper (common_bag_ws_proxy.par), if present next to this file.

The source that worked last is tried first the next time, and one whose token
the upstream rejected is tried last.

The token is cached and shared by every session until shortly before it
expires, so opening a session doesn't cost a token fetch. A new
`gcloud auth application-default login` replaces it at the next session.
"""

import asyncio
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
import google.auth._cloud_sdk
import google.auth.credentials
import google.auth.environment_vars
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
# For a whole gcloud run; its own limit is 300 s per HTTP request.
_GCLOUD_TIMEOUT_S = 30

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
# Guards writes to _cached_token and _sources, which invalidate() makes from the
# event loop while a fetch may hold _lock for many seconds.
_cache_lock = threading.Lock()
# Failed fetches so far, and the last one's error. Callers that waited on _lock
# while a fetch failed get its error instead of each trying every source again.
_failed_fetches = 0
_last_failure = ""
_adc_credentials: google.auth.credentials.Credentials | None = None


def _adc_file_mtime() -> int | None:
    """When the ADC file was last written, in ns; None if there is none."""
    path = (
        os.environ.get(google.auth.environment_vars.CREDENTIALS)
        or google.auth._cloud_sdk.get_application_default_credentials_path()
    )
    try:
        return os.stat(path).st_mtime_ns
    except OSError:
        return None


# _adc_file_mtime() of the login that _cached_token and _sources come from.
_login_mtime = _adc_file_mtime()


def _utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


def _as_utc(expiry: datetime.datetime | None) -> datetime.datetime:
    if expiry is None:
        return _utcnow() + _ASSUMED_LIFETIME
    if expiry.tzinfo is None or expiry.utcoffset() is None:
        return expiry.replace(tzinfo=datetime.timezone.utc)
    return expiry.astimezone(datetime.timezone.utc)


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


def _token_from_adc() -> AccessToken:
    global _adc_credentials
    credentials = _adc_credentials
    if credentials is None:
        credentials, _ = google.auth.default(scopes=list(_SCOPES))
    # Kept only if the refresh works, so a new login on disk is picked up.
    _adc_credentials = None
    # Only called when the cache is stale, so always refresh.
    credentials.refresh(_TimedRequest())
    token = _validate_token(credentials.token, "ADC refresh")
    _adc_credentials = credentials
    return AccessToken(token, _as_utc(credentials.expiry), "adc")


def _run_gcloud(args: list[str]) -> subprocess.CompletedProcess[str]:
    """Like subprocess.run(), with a time limit that also holds on Windows.

    gcloud is a batch file there. At the limit, run() would end only the cmd.exe
    that runs it, and then wait for the real gcloud to close the output.
    """
    with subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    ) as process:
        try:
            stdout, stderr = process.communicate(timeout=_GCLOUD_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/T", "/F", "/PID", str(process.pid)],
                    capture_output=True,
                    check=False,
                )
            process.kill()
            raise
    return subprocess.CompletedProcess(args, process.returncode, stdout, stderr)


def _token_from_gcloud() -> AccessToken:
    gcloud = shutil.which("gcloud")
    if not gcloud:
        raise RuntimeError("gcloud CLI not found on PATH")
    result = _run_gcloud(
        [gcloud, "auth", "application-default", "print-access-token", "--format=json"]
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
# _SOURCES in the order to try them. The cached token's source is first.
_sources = _SOURCES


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
    if (
        token
        and token.expiry - _utcnow() > _EXPIRY_MARGIN
        and _adc_file_mtime() == _login_mtime
    ):
        return token
    return None


def _forget_replaced_login() -> None:
    """Starts over if the ADC file changed since the last fetch.

    The old account's token can still be valid, but the user may have logged in
    again because that account has no access to the project.
    """
    global _adc_credentials, _cached_token, _login_mtime, _sources
    # Read before the fetch, so that a login during it counts as a new one.
    mtime = _adc_file_mtime()
    if mtime == _login_mtime:
        return
    logging.info("The Application Default Credentials file changed; reloading it")
    with _cache_lock:
        _login_mtime = mtime
        _cached_token = None
        _adc_credentials = None
        _sources = _SOURCES


def _timeout_error() -> str:
    return f"Timed out after {FETCH_TIMEOUT_S} s waiting for an access token"


def get_access_token() -> AccessToken:
    """Returns a cached or freshly fetched token. Blocks; call off the event loop."""
    global _cached_token, _failed_fetches, _last_failure, _sources
    failed_before = _failed_fetches
    # Waiting threads would otherwise pile up behind a stuck fetch.
    if not _lock.acquire(timeout=FETCH_TIMEOUT_S):
        return _fallback_token(_timeout_error())
    try:
        _forget_replaced_login()
        if token := _fresh_cached_token():
            return token
        # A fetch failed while this call waited. The sources' timeouts (30 s
        # for gcloud) would otherwise add up per queued session.
        if _failed_fetches != failed_before:
            return _fallback_token(_last_failure)
        errors = []
        for source in _sources:
            name, fetch = source
            try:
                token = fetch()
            except Exception as e:  # Each source fails in its own way.
                errors.append(f"{name}: {type(e).__name__}: {e}")
                continue
            if errors:
                logging.info("Skipped token sources: %s", "; ".join(errors))
            logging.info(
                "Fetched access token from %s, expires %s",
                name,
                token.expiry.isoformat(),
            )
            with _cache_lock:
                _cached_token = token
                _sources = (source, *(s for s in _sources if s != source))
            return token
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
    until it expires. Its source is tried last from now on, and ADC is reloaded
    from disk. A token another caller already replaced stays replaced.
    """
    global _adc_credentials, _cached_token, _sources
    with _cache_lock:
        if _cached_token is None or _cached_token.token != token.token:
            return False
        _cached_token = None
        _adc_credentials = None
        _sources = (*_sources[1:], _sources[0])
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
