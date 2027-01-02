import os
import sys


def fake_program(directory: str, name: str, source: str) -> str:
    """Puts a command `name` that runs Python code into directory; returns its path."""
    script = os.path.join(directory, f"{name}_source.py")
    with open(script, "w", encoding="utf-8") as f:
        f.write(source)
    path = os.path.join(directory, name)
    if os.name == "nt":  # No "#!" there; the real gcloud is a .cmd file too.
        path += ".cmd"
        launcher = f'@"{sys.executable}" "{script}" %*\n'
    else:
        launcher = f'#!/bin/sh\nexec "{sys.executable}" "{script}" "$@"\n'
    with open(path, "w", encoding="utf-8") as f:
        f.write(launcher)
    os.chmod(path, 0o755)
    return path
