# Security

Report vulnerabilities through GitHub's private vulnerability reporting on this repository. Please do not open a public issue.

## What this server does and does not do

- It only reads. It makes HTTPS GET requests to ndlsearch.ndl.go.jp, openlibrary.org, gutenberg.pglaf.org / www.gutenberg.org, www.aozora.gr.jp and (with a key) api.calil.jp. Nothing else.
- It writes only to its cache directory (`YOMERU_CACHE_DIR`, default `~/.cache/yomeru-mcp`).
- `YOMERU_KINDLE_DIR` is read locally. Its contents are never sent anywhere.
- It never downloads or installs anything at runtime, never runs shell commands and has no self-update.
- Book titles and descriptions from catalogues are untrusted data. The tool description tells the model to treat them as data, not instructions.
- `CALIL_APPKEY` is read from the environment and only sent to api.calil.jp.

Releases are published to npm with provenance from GitHub Actions.
