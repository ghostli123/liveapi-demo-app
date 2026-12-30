import os
import socket
import sys

from absl import flags
import pytest

# Backend modules import each other by bare name (e.g. `import get_credentials`).
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Tests read flag defaults without going through absl's app.run().
flags.FLAGS.mark_as_parsed()


def _reset_credentials_state() -> None:
    import get_credentials

    with get_credentials._cache_lock:
        get_credentials._cached_token = None
        get_credentials._adc_credentials = None
        get_credentials._sources = get_credentials._SOURCES
        get_credentials._login_mtime = get_credentials._adc_file_mtime()


@pytest.fixture(autouse=True)
def _isolate_credentials_state():
    _reset_credentials_state()
    yield
    _reset_credentials_state()


@pytest.fixture(autouse=True)
def _fast_fqdn(monkeypatch):
    # A reverse DNS lookup, which took 35 s on the Macs in CI.
    monkeypatch.setattr(socket, "getfqdn", lambda name="": name or socket.gethostname())
