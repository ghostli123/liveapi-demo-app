import os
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
        get_credentials._clear_adc_credentials_locked()
        get_credentials._preferred_source = None
        get_credentials._demoted_sources.clear()
        get_credentials._source_by_tag.clear()
        get_credentials._recent_invalidations.clear()


@pytest.fixture(autouse=True)
def _isolate_credentials_state():
    _reset_credentials_state()
    yield
    _reset_credentials_state()
