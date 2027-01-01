"""Log lines that Cloud Logging understands, for a server on Cloud Run."""

import datetime
import json
import logging


class JsonFormatter(logging.Formatter):
    """Formats a record as one line of JSON, with the fields Cloud Run's agent reads.

    Plain lines get no severity there, and a traceback becomes one entry per
    line, so errors can't be filtered for and Error Reporting misses them. See
    https://docs.cloud.google.com/logging/docs/structured-logging.
    """

    def format(self, record: logging.LogRecord) -> str:
        time = datetime.datetime.fromtimestamp(record.created, datetime.timezone.utc)
        return json.dumps(
            {
                "severity": record.levelname,
                "message": super().format(record),  # Ends with any traceback.
                "time": time.isoformat(),
                "logging.googleapis.com/sourceLocation": {
                    "file": record.filename,
                    "line": str(record.lineno),
                    "function": record.funcName,
                },
            }
        )
