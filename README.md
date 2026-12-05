# yomeru-mcp

An MCP server that answers one question for a book: **what is the fastest legal way to read it?**

Give it a title (in any language) or an ISBN. It returns:

- **Copies you already own** (from a folder of Kindle highlight notes, optional)
- **Free, legal editions**: Aozora Bunko (青空文庫) and Project Gutenberg, with the copyright basis for each
- **Library holdings with live loan status** at the libraries you choose, via Calil (カーリル, optional key)
- **Every edition it matched**, including Japanese translations of foreign books and the original of a translated one, each with an ISBN and a confidence level
- **A recommendation**: what to read today, and what to wait for

It never turns "the source did not answer" into "not available". Every source reports `found`, `not_found`, `partial`, `error`, `rate_limited` or `skipped`, and the recommendation names anything that was not checked.

It works with **no API keys**. A Calil key adds library loan status.

## Install

The server runs over stdio as `npx -y yomeru-mcp`. Any MCP client that starts a stdio server can use it. In Cursor and other clients, set the command to `npx` and the arguments to `-y yomeru-mcp`.

### Claude Code

```sh
claude mcp add yomeru -- npx -y yomeru-mcp
```

This adds the server to the current project only. To use it in every project, add `--scope user` before `--`. To share it through version control, add `--scope project`. Claude Code then writes `.mcp.json` in the project root and asks each person to approve the server:

```json
{
  "mcpServers": {
    "yomeru": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "yomeru-mcp"]
    }
  }
}
```

Keep API keys out of `.mcp.json`. Set them in a local or user scope instead.

### Codex

```sh
codex mcp add yomeru -- npx -y yomeru-mcp
```

This writes a `[mcp_servers.yomeru]` table to `~/.codex/config.toml`. You can also write the table by hand. [Configuration](#configuration) shows it with environment variables.

Try it without an MCP client:

```sh
npx -y yomeru-mcp find "Influence" Cialdini
npx -y yomeru-mcp find 9784414304220
```

The first run downloads the Aozora Bunko list (about 2 MB) and, for non-Japanese titles, the Project Gutenberg catalogue (about 6 MB). Both are cached for a week.

## Tools

| Tool | What it does |
|---|---|
| `find_reading_options` | `query` (title or ISBN), optional `author`. Returns editions, reading options, a recommendation, a per-source status and the required attribution. |
| `list_libraries` | `pref`, optional `city`. Lists Calil library system IDs to put in `YOMERU_LIBRARIES`. Needs `CALIL_APPKEY`. |

## Configuration

All optional.

| Variable | Effect |
|---|---|
| `CALIL_APPKEY` | Calil API key ([free registration](https://calil.jp/api/dashboard/)). Enables library lookups. |
| `YOMERU_LIBRARIES` | Comma-separated Calil system IDs, for example `Tokyo_Setagaya,Tokyo_Meguro`. |
| `YOMERU_KINDLE_DIR` | A folder of Markdown notes with `kindle-sync:` front matter (as written by the Obsidian Kindle Highlights plugin). Used to say "you already own this". Read only; titles never leave your machine. |
| `YOMERU_JURISDICTION` | `JP` (default) or `US`. Decides when a Project Gutenberg book counts as free. |
| `YOMERU_CACHE_DIR` | Cache location. Default `~/.cache/yomeru-mcp`. |
| `YOMERU_DEADLINE_MS` | Time budget for one lookup, default `45000`. A source that has not answered by then is reported as `error` (unknown), never as not found, and keeps loading in the background so the next lookup is fast. |

Example with everything on, in Claude Code:

```sh
claude mcp add yomeru \
  -e CALIL_APPKEY=your-key \
  -e YOMERU_LIBRARIES=Tokyo_Setagaya \
  -e YOMERU_KINDLE_DIR="$HOME/Obsidian/Kindle" \
  -- npx -y yomeru-mcp
```

The same in Codex. Pass each variable as `--env KEY=value` before `--`:

```sh
codex mcp add yomeru \
  --env CALIL_APPKEY=your-key \
  --env YOMERU_LIBRARIES=Tokyo_Setagaya \
  --env YOMERU_KINDLE_DIR="$HOME/Obsidian/Kindle" \
  -- npx -y yomeru-mcp
```

The command writes this to `~/.codex/config.toml`. TOML does not expand `$HOME`, so write the full path if you edit the file by hand:

```toml
[mcp_servers.yomeru]
command = "npx"
args = ["-y", "yomeru-mcp"]

[mcp_servers.yomeru.env]
CALIL_APPKEY = "your-key"
YOMERU_LIBRARIES = "Tokyo_Setagaya"
YOMERU_KINDLE_DIR = "/Users/you/Obsidian/Kindle"
```

## How "free" is decided

- **Aozora Bunko**: the library itself confirms each work is out of copyright, or that the rights holder allows free publication. Those works are offered as free.
- **Project Gutenberg**: Gutenberg clears works under US law, which is not the same as Japanese law. Under `JP`, a Gutenberg book counts as free only when every author and translator died in 1957 or earlier. That covers Japan's 70-year term plus the wartime extension for some Allied-country authors. Anything else is listed in `notes` as "free in the US, not confirmed in Japan".

This tool is not legal advice. It does not search or link to shadow libraries.

## How editions are matched

1. An ISBN query is looked up directly: National Diet Library (NDL Search) for Japanese ISBNs, Open Library for the rest.
2. A title query searches NDL and Open Library. Only records whose main title matches and that share an author family name are kept.
3. For a foreign book, NDL is searched for Japanese editions whose cataloguing notes (`原タイトル`) name the original title. For a Japanese translation, Open Library is searched for the original.
4. Each edition carries a confidence: `isbn` (you gave the ISBN), `title_author` (main title and author both match), or `candidate` (title only, no author given).

## Being a good API citizen

Requests to each service are serialized, spaced out (NDL 2s, Calil 2s, Open Library 1s), cached for a day, and identify this project in the User-Agent. NDL's rate limit is answered with a backoff and then reported as `rate_limited`, never as an empty result. If you run this at volume, register your use with the National Diet Library first.

## Data sources and attribution

Each response lists what it used in `attribution`. When showing library names or loan status from Calil, link to Calil, as its terms require.

- National Diet Library Search (国立国会図書館サーチ)
- Open Library
- Aozora Bunko (青空文庫)
- Project Gutenberg
- Calil (カーリル)

## Develop

```sh
npm install
npm run build
npm test
```

The `eval/` folder holds the golden-set harness used to measure matching accuracy against real catalogue records.

## License

MIT
