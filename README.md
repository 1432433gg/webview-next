# WebView Next

A private renderer for Reader Next. Install one edition from this checkout with Node 24 or Docker Compose. Lite uses Chromium Headless Shell. Full uses complete Chromium in headless mode and can hold a site prompt for a human. Both images include Noto CJK and run sandboxed as the node user.

## Pinned pair

Use Reader 1.3.0 with one fresh WebView 2.0.0 renderer after publication. Both platforms (`linux/amd64`, `linux/arm64`) use the same tags. Reader latest tracks 1.3.0. Pin both images explicitly for reproducible upgrades.

```sh
export READER_IMAGE=ghcr.io/1432433gg/reader-next:1.3.0
export EDITION=lite  # use full for interactive prompts
export WEBVIEW_IMAGE=ghcr.io/1432433gg/webview-next:2.0.0-$EDITION
docker pull "$READER_IMAGE"
docker pull "$WEBVIEW_IMAGE"
```

Back up Reader data and configuration first and keep its storage mounted. Use a private network and matching service keys. To revert, restore the previous configuration and pin Reader 1.2.7 and WebView 1.1.2. Restore a compatible backup separately if needed. Source compatibility was tested in simulation only.

See the [release notes](releases/v2.0.0.md) for the exact edition tags. For pulled images set WEBVIEW_EDITION to the selected edition, run `docker tag "$WEBVIEW_IMAGE" "webview-next:2.0.0-$EDITION"` locally and use --no-build in place of --build below.

## Fresh installation

Generate a random service key once with `openssl rand -hex 32`. Supply it as WEBVIEW_INTERACTIVE_TOKEN to both services through private environment files. Keep it out of source control and browser configuration. Use a new renderer container. Keep Reader's storage intact.

~~~sh
export REVISION=$(git rev-parse HEAD)
export WEBVIEW_EDITION=lite  # or full
# Export WEBVIEW_INTERACTIVE_TOKEN from your secret store first
docker compose -f docker/compose.yml up --build -d --wait
docker compose -f docker/compose.yml exec -T webview node --input-type=module - < tests/container-smoke.mjs
~~~

Local image names are webview-next:2.0.0-lite and webview-next:2.0.0-full. Build on native Linux amd64 or arm64. Use the included seccomp profile and a host that permits sandboxed user namespaces. Do not disable the sandbox.

On one host attach Reader to the same private Compose network with REMOTE_WEBVIEW_URL=http://webview:8050. Do not publish the renderer port. Across hosts bind only on a private VPN interface, restrict inbound access to Reader and use the VPN address or an authenticated TLS tunnel. A healthy process with a missing or mismatched caller key returns 404 on private calls. A missing server key prevents startup. Only allow trusted sources and restrict outbound access to sensitive networks at the host boundary.

## Development

~~~sh
npm ci
npx playwright install --with-deps chromium
npm test
npm run build
npm start
~~~

Use the same environment variables locally. See [API](docs/api.md) and [.env.example](.env.example). Run node tests/measure.mjs output shell full headed on a desktop or under Xvfb to compare synthetic pages.

## 致谢

- [hectorqin/remote-webview](https://hub.docker.com/r/hectorqin/remote-webview)
- [microsoft/playwright](https://github.com/microsoft/playwright)
- [chromium/chromium](https://github.com/chromium/chromium)
