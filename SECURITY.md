# Security Policy

## Supported versions

This project ships from `main` as a single release line: only the latest
version published to npm (`npm view mcp-video-analyzer version`) receives
security fixes. Older versions are not patched — upgrade instead.

## Reporting a vulnerability

Report privately through GitHub, **not** in a public issue:

[**Report a vulnerability**](https://github.com/guimatheus92/mcp-video-analyzer/security/advisories/new)
(repository → Security → Advisories → *Report a vulnerability*)

Please include the affected version, a reproduction, and the impact you
observed. Expect an acknowledgement within 7 days; a fix ships as a patch
release with a published advisory crediting the reporter unless you ask
otherwise.

## Scope

This server runs locally and drives external binaries and network sources, so
these are the parts worth looking at:

- command construction around the spawned binaries (`yt-dlp`, the bundled
  `ffmpeg-static`, the whisper CLI) — argument injection through a URL, a file
  path, or an env var;
- **the destination of any outbound request** — the `url` tool argument is
  attacker-reachable whenever the driving agent reads untrusted content, so a
  path that reaches loopback, a LAN range, cloud metadata, or a UNC share is in
  scope. `MCP_ALLOW_PRIVATE_URLS=1` is a deliberate operator opt-in and is not
  itself a finding; a way *around* the guard is (a redirect hop, an address
  encoding, a sink that skips it, or anything reaching metadata with the opt-in
  on). See "Network destinations" in the README for what is enforced;
- path handling for downloads, temp files and sidecars written next to local
  videos (`MCP_WRITE_SIDECARS`);
- credential handling for `YTDLP_COOKIES` / `YTDLP_COOKIES_FROM_BROWSER`,
  `OPENAI_API_KEY`, `TWELVELABS_API_KEY`, `SERPBASE_API_KEY` and `APIFY_TOKEN` — these must never
  reach stdout, a warning, or an analysis sidecar.

Out of scope: vulnerabilities in `yt-dlp`, ffmpeg, whisper or any other
external tool the user installs — report those upstream. Dependency advisories
are already tracked by the `Security` workflow (`npm audit`) and Dependabot;
open a normal issue if one is missed.
