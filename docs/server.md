# Running the server

- [Options](#options)
- [Access from other machines](#access-from-other-machines)
- [Who can use the server](#who-can-use-the-server)
- [Session limits and timeouts](#session-limits-and-timeouts)
- [Credentials](#credentials)
- [Outbound proxy](#outbound-proxy)
- [Cloud Run](#cloud-run)

## Options

Pass these to `python backend/main.py`. The server refuses to start if an argument isn't an option.

| Option | Default | Purpose |
| --- | --- | --- |
| `--project_id` | `$GOOGLE_CLOUD_PROJECT`, then `live-api-webrtc-testing` | Project used for Live API sessions and simulated function calls. |
| `--host` | `127.0.0.1`; every interface on Cloud Run | Address to listen on. See [Access from other machines](#access-from-other-machines). |
| `PORT` (environment variable) | `8080` | Port to listen on. |
| `--allowed_hosts` | none | Extra host names browsers may use to reach the server. See [Who can use the server](#who-can-use-the-server). |
| `--allowed_host_suffixes` | `.googleapis.com` | Domains, with their subdomains, that the proxy may connect to. It sends them its access token, so keep the list tight. |
| `--max_sessions` | `0` (no limit) | Most sessions held at once. Set it on public deployments. |
| `--idle_timeout_s` | `900` | The browser ends a session after this many seconds without conversation or user input. `0` disables it. |
| `--ws_heartbeat_s` | `20` | Seconds between WebSocket pings to the browser and to the Live API. `0` disables them. |
| `--fr_simulator_model` | `gemini-3-flash-preview` | Model that simulates function results. |
| `--fr_simulator_thinking_level` | `low` | Its thinking level. Empty uses the model's default. |
| `--common_bag_ws_port` | `8765` | Local port behind the `autopush-common` environment; used for the [mock](development.md#the-mock-live-api). |
| `--debug` | off | Debug logging, including a preview of every proxied message. |

## Access from other machines

The server has no login and starts sessions on its own credentials, so by default only this machine can reach it. `--host=0.0.0.0` (`::` for IPv6 too) lets other machines connect.

Browsers allow the microphone, camera, screen sharing and audio playback only on HTTPS pages and on `http://localhost`. So from another machine, either put the server behind a TLS proxy or use an SSH tunnel, and open http://localhost:8080:

```sh
ssh -L 8080:localhost:8080 <server>
```

A TLS proxy has to forward WebSocket upgrades, and the server has to know the public host name: start it with `--allowed_hosts=demo.example.com`. Caddy needs only `reverse_proxy 127.0.0.1:8080`. nginx needs these lines:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

The Docker image listens on every interface, so that `docker run -p` can reach it. Publish the port as `-p 127.0.0.1:8080:8080` to keep it local. Server options go after the image name, and the project comes from `$PROJECT_ID`, then `$GOOGLE_CLOUD_PROJECT`.

## Who can use the server

Browsers can use the API and WebSocket only from the app's own pages, under an allowed host name. Other websites can't use the server's credentials, also not through DNS rebinding. Clients that send no `Origin` header, such as `scripts/smoke_test.py`, are allowed.

Always allowed are localhost, IP addresses, this machine's names, and `*.run.app` on Cloud Run. Add others, such as a custom domain or the public host of a proxy that rewrites `Host`, with `--allowed_hosts`:

- An entry is a host name, not a URL: `demo.example.com` allows pages on any port, `demo.example.com:8443` only on that one.
- Separate entries with commas.
- `*` accepts any `Host` header, which turns off the protection against DNS rebinding. Pages on another host are still refused unless it is listed by name.

The page's Content-Security-Policy (`CONTENT_SECURITY_POLICY` in `backend/main.py`) allows scripts, styles, fonts and connections only from and to the server, and stops other sites from framing the page.

## Session limits and timeouts

**`--max_sessions`** bounds the upstream connections one instance can be made to open. It counts sessions that are still connecting. Above it, a connect request gets HTTP 503; the browser retries for about 6 seconds (30 when resuming), then shows the error. A slot frees when the browser disconnects, gives up connecting, or reconnects after a drop, and after 60 seconds if a session never connects.

**`--idle_timeout_s`** keeps an abandoned tab from holding its connection and slot. The page enforces it, because the server can't tell: WebRTC media bypasses it, and an open microphone streams while nobody is there.

**`--ws_heartbeat_s`** keeps proxies from closing quiet sessions, and ends a session whose browser or upstream has gone away without a word. The server also sends the page a message every half interval. When none arrives for 20-30 seconds (at the default), the page treats the connection as lost and resumes the session. After a network change that the browser notices, both connections are checked at once, and a dead one is replaced within about 5 seconds.

**Connecting**: the browser sends the connect request again every second until it is answered, for up to 30 seconds, and tries up to four times if the server is unreachable or answers 502-504. The session then has 30 seconds to be set up, plus time to upload a voice sample or avatar image on a slow connection.

**Function calls**: the simulator has 25 seconds to answer. After that the model gets an error as the function's result.

## Credentials

The backend tries these in order, and the log says which one it used:

1. Application Default Credentials, through google-auth
1. `gcloud auth application-default print-access-token`
1. The LOAS helper `backend/common_bag_ws_proxy.par`, if present

The second helps on machines with certificate-based access, where google-auth's own refresh fails with "Account restricted" but gcloud works. Later fetches start with the source that worked last, and one whose token is rejected moves to the end.

- All sessions share one cached token, which is refreshed 2 minutes before it expires. The Live API checks it only when a session opens.
- After a new `gcloud auth application-default login`, the next session uses the new account, without a restart.
- A rejected token (e.g. a revoked one) is dropped. That session may end with "Request had invalid authentication credentials"; the next one gets a new token.
- If no token arrives within 15 seconds, the session closes with "Server could not get Google Cloud credentials; see the server log".

## Outbound proxy

Set `https_proxy` or `all_proxy`, and `no_proxy` for exceptions. The token fetch, the Live API connection and the function-call simulator all use them.

- A proxy without a scheme (`proxy.corp:3128`) is taken as `http://`.
- Connections go through an HTTP proxy as CONNECT tunnels, so it never sees the access token.
- A SOCKS proxy (`socks5://`) needs `pip install python-socks PySocks`. The simulator can't use one, so function calls fail.
- If the proxy refuses the tunnel, the session closes with its reason, e.g. `proxy rejected connection: HTTP 407`.

## Cloud Run

About the flags in the [deploy command](../README.md#deploy-to-cloud-run):

- `--timeout 3600`: Cloud Run ends a request, including a WebSocket, after the timeout. The default of 300 seconds cuts every session at 5 minutes.
- `--session-affinity`: keeps a browser's requests and its WebSocket on the instance that holds its session.
- `--concurrency 80`: each session's WebSocket counts as one request for as long as it lasts, so keep this well above the sessions you expect on an instance, and above `--max_sessions`. At the limit, or at its CPU limit, Cloud Run sends further requests to another instance, and function calls fail with "Unknown session". An avatar session over the WebSocket takes roughly a tenth of a CPU core; over WebRTC the media bypasses the server.

To set server options, add `--args` with a comma-separated list:

```sh
--args=--max_sessions=10,--allowed_hosts=demo.example.com
```

If an option itself needs a comma, choose another separator between carets:

```sh
"--args=^@^--allowed_hosts=demo.example.com,localhost:8080@--max_sessions=10"
```

The server writes its log there as JSON, so that the Logs Explorer can filter by severity and shows an error and its traceback as one entry. To read the last day's warnings and errors in a terminal, use this command; `gcloud run services logs read` prints only the time of such entries.

```sh
gcloud logging read --project YOUR_PROJECT_ID \
  'resource.labels.service_name="SERVICE_NAME" AND logName:stderr AND severity>=WARNING' \
  --format 'value(timestamp,severity,jsonPayload.message)'
```

Behind IAP, an open page can't start or resume a session once its sign-in has expired. It then asks the user to reload, which signs in again and keeps the conversation.

To open a service deployed with `--no-allow-unauthenticated`, deploy it with `--args=--allowed_hosts=localhost:8080`, since the proxy below sends the service's own host name. Then run this and go to http://localhost:8080:

```sh
gcloud run services proxy SERVICE_NAME --region us-central1 --project YOUR_PROJECT_ID
```
