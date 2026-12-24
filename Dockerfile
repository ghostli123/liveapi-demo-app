# Pull from Google's Docker Hub mirror so unauthenticated CI runners and Cloud
# Build do not hit Docker Hub 429 rate limits.
FROM mirror.gcr.io/library/python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080

WORKDIR /app

# Install dependencies first so code changes don't invalidate this layer.
COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

COPY backend backend
COPY frontend frontend
# aiohttp sends FILE.gz instead of FILE to browsers that accept gzip. Built here
# only, so an edited file in a checkout can't be hidden by an old .gz. The
# avatar image (JPEG) and the icon fonts are already compressed.
RUN find frontend -type f ! -name '*.jpg' ! -name '*.woff2' -exec gzip -9 -k {} +

RUN useradd --system --uid 10001 app
USER app

# main.py imports its sibling modules by name.
WORKDIR /app/backend
EXPOSE 8080

# `exec` makes python PID 1, so it receives Cloud Run's SIGTERM and shuts down
# cleanly instead of being killed when the grace period ends. Outside Cloud Run
# the server binds 127.0.0.1, which `docker run -p` can't reach; publish the
# port as `-p 127.0.0.1:8080:8080` to keep it off the network.
# Without $PROJECT_ID the flag is empty, and the server uses
# $GOOGLE_CLOUD_PROJECT or its default.
# "$@" is any arguments after the image name, or from `gcloud run deploy
# --args`: more server flags. The last item is the shell's $0, not an argument.
ENTRYPOINT ["/bin/sh", "-c", "exec python main.py --project_id=\"$PROJECT_ID\" --host=0.0.0.0 \"$@\"", "main.py"]
