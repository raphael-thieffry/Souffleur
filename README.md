# Souffleur

> 🇫🇷 [Version française](README.fr.md)

**Copilot-style inline code completion for VS Code, powered by Claude Haiku through the official `claude` CLI — so it runs on your Claude subscription instead of a pay-per-token API key.**

You type, pause, and a grey "ghost text" suggestion appears; press **Tab** to accept it. Under the hood, Souffleur keeps a single [Claude Code](https://code.claude.com) process alive and drives it like a completion engine.

> In French theatre, the *souffleur* (prompter) is the person who whispers the next line to the actors.

## Features

- **Automatic suggestions** while you type, or on demand with **Alt+\\**.
- **Single-line or multi-line** depending on where the cursor is, with **fill-in-the-middle**: code after the cursor is taken into account.
- **Cross-file context**: snippets from your other open files, picked by Jaccard similarity (the same technique Copilot uses).
- **Cache and "typing as suggested"**: typing the start of a suggestion does not send a new request.
- **Quota display**: the status bar shows your subscription usage (5-hour and 7-day windows), as reported by the CLI.
- **Secrets excluded**: `.env`, keys, `secrets/`… are never sent to the model.
- **Latency**: ~1.4–1.6 s median and ~2.5 s at p90 per request, which is basically the Haiku API response time plus ~50 ms of CLI overhead. Cached suggestions are instant.

## Status

This is a personal project and a proof of concept. It works well enough to use every day, but it is **not** a polished product. It has been tested on Linux with Claude Code 2.1.x and VS Code 1.141.

## Requirements

1. **Claude Code** installed, with the `claude` binary on your `PATH` (or in `~/.local/bin`).
2. Logged in with a Claude account: run `claude` once, then `/login`. Check with `claude auth status` (it should say `"authMethod": "claude.ai"`).
3. VS Code ≥ 1.90 and Node.js ≥ 18 (to build).

## Installation

Download `souffleur.vsix` from the [latest release](https://github.com/raphael-thieffry/Souffleur/releases/latest), then:

```bash
code --install-extension souffleur.vsix
```

Or in VS Code: *Extensions* view → `…` menu → *Install from VSIX…*

To build it from source instead:

```bash
git clone https://github.com/raphael-thieffry/Souffleur.git && cd Souffleur
npm install
npm run package                          # builds souffleur.vsix
code --install-extension souffleur.vsix
```

## Usage

| Action | How |
|---|---|
| Automatic suggestion | Type, then pause (~250 ms) |
| Ask for a suggestion | **Alt+\\** (command *Souffleur: Proposer une suggestion maintenant*) |
| Accept | **Tab**; word by word: **Ctrl+→** (built-in VS Code shortcut) |
| Dismiss | **Esc**, or keep typing |
| Pause automatic suggestions | Click **Souffleur** in the status bar → pause |
| Detailed logs (latency, prompts) | Status bar → show logs, or *Output* panel → *Souffleur* |

> The UI strings (command titles, setting descriptions) are currently in French.

## Main settings

| Setting | Default | What it does |
|---|---|---|
| `souffleur.autoTrigger` | `true` | Suggest while typing (otherwise only on Alt+\\) |
| `souffleur.model` | `haiku` | Model passed to `claude --model`; the alias follows the latest Haiku |
| `souffleur.effort` | `low` | `claude --effort`; `low` disables *thinking*, which is essential for latency |
| `souffleur.debounceMs` | `250` | Typing pause before an automatic request |
| `souffleur.multiline` | `auto` | `auto` / `always` / `never` |
| `souffleur.maxPrefixChars` / `maxSuffixChars` | `6000` / `1500` | Context sent before / after the cursor |
| `souffleur.neighborSnippets` | `true` | Include snippets from other open files |
| `souffleur.excludeFiles` | `.env`, keys, `secrets/`… | Files never sent to the model |
| `souffleur.disabledLanguages` | `plaintext`, `scminput` | Languages without suggestions |
| `souffleur.poolSize` | `1` | Number of warm `claude` processes (~200 MB each) |
| `souffleur.idleShutdownMinutes` | `15` | Stop the processes after inactivity |
| `souffleur.claudePath` | *(auto)* | Path to the binary if auto-detection fails |

## How it works

### The core idea: one long-lived `claude` process

The naive approach, running `claude -p "…"` on every keystroke, costs **~2.7 s** just in process startup, even with every option tuned down. That is too slow for autocompletion.

Instead, Souffleur starts **one `claude` process and keeps it alive**. It talks to it over stdin/stdout using the CLI's `stream-json` protocol (the one the Agent SDK uses). With a warm process, a request takes **0.8–1.6 s**, almost all of it spent in the API.

```
 VS Code                     Souffleur (extension host)                   claude process
┌─────────────┐  provide    ┌───────────────────────────────────┐ stdin  ┌──────────────────────┐
│ editor      │ ──────────▶ │ provider.ts   (VS Code adapter)   │ JSONL  │ claude -p            │
│ ghost text  │             │ completionService.ts              │ ─────▶ │  --input-format      │
│ Tab / Esc   │ ◀────────── │   cache → in-flight reuse →       │        │     stream-json      │
└─────────────┘  suggestion │   debounce → prompt → stream →    │ ◀───── │  --output-format     │
                            │   post-process                    │ stdout │     stream-json      │
                            │ engine.ts → claudeWorker.ts       │ JSONL  │  --model haiku       │
                            └───────────────────────────────────┘        │  --effort low …      │
                                                                         └──────────┬───────────┘
                                                                                    │ HTTPS, OAuth handled
                                                                                    ▼ by claude itself
                                                                           Anthropic API (Haiku)
```

Each completion goes through the same loop:

1. The process is started in the background **on your first keystroke** in an eligible file, so its ~0.7 s startup overlaps with the debounce. A tiny warm-up request then opens the HTTPS connection and primes the prompt cache.
2. Each suggestion sends **one user message**: the file around the cursor with a `<CURSOR/>` marker. Haiku streams back `<completion>…</completion>`.
3. Generation is **interrupted as soon as the answer is good enough**: closing tag received, end of line in single-line mode, too many lines in block mode. This saves both latency and quota.
4. A **`/clear`** message then resets the conversation (local, no network call), so every completion starts from an empty context.
5. If you keep typing while a request is running and what you type matches the start of what the model is writing, the request is **reused**. Otherwise it is interrupted (~10 ms) and a new one starts.

The `claude` process is launched with everything it doesn't need turned off:

```
claude -p --model haiku --effort low --tools "" --system-prompt <short prompt>
       --setting-sources "" --strict-mcp-config --no-session-persistence
       --input-format stream-json --output-format stream-json --verbose --include-partial-messages
```

| Flag | Why |
|---|---|
| `--effort low` | Haiku thinks adaptively by default, which adds seconds. This is the only setting found to reliably turn it off. |
| `--tools ""` | A completion needs no tools, and tool definitions cost tokens. |
| `--system-prompt` | Replaces Claude Code's long system prompt with a short completion-engine prompt. |
| `--setting-sources ""`, `--strict-mcp-config` | Ignore user/project settings (hooks would run on every keystroke!) and MCP servers. |
| `--no-session-persistence` | Don't write a transcript to `~/.claude/projects` for every keystroke. |
| `--include-partial-messages` | Token-by-token events, needed to stop the generation early. |

### Life of a suggestion

Most of the logic lives in `src/core/`, which has no dependency on VS Code, so it can be unit-tested in plain Node with a fake `claude` binary.

1. **Position filter.** An automatic request in the middle of a line is only made if what follows the cursor is closing punctuation (`)`, `]`, `;`…). This is Copilot's rule.
2. **Cache.** If you typed the beginning of an earlier completion at the same place, the rest is served from the cache. No request is sent.
3. **In-flight request.** A request that is still relevant is awaited; a stale one is interrupted. When VS Code cancels a call on each keystroke, the request is *not* killed: its result lands in the cache and often serves the next keystroke (again, Copilot's strategy).
4. **Debounce** (automatic requests only, 250 ms).
5. **Prompt.** Choice between single-line and multi-line mode (block mode on an empty line or after `{`, `:`…). The prefix and suffix are truncated on line boundaries, and up to 3 snippets from other open files are added (20-line windows ranked by Jaccard similarity).
6. **Streaming** with early stop.
7. **Post-processing.** This step extracts the text between the tags, removes any echo of code already before the cursor, and fixes indentation. In the middle of a line, it merges with the closing characters that already follow the cursor. In block mode, it truncates by indentation, drops lines that duplicate the suffix and rejects repetitive loops.
8. **After you accept** with Tab, a block-mode request for "what comes next" fires immediately, without debounce.

### Prompting a chat model for fill-in-the-middle

Haiku is a chat model, not a FIM model trained on special prefix/suffix tokens. So the FIM task is **described in plain language** in a short, stable system prompt (which Claude Code caches). The hole is marked with an explicit `<CURSOR/>` tag:

```
<snippets>
<snippet path="src/money.ts">
…20-line window from another open file…
</snippet>
</snippets>
<file path="src/cart.ts" language="typescript">
…prefix…<CURSOR/>…suffix…
</file>
<mode>line</mode>
```

The model answers `<completion>TEXT</completion>`. In the benchmark, these tags gave **68 % exact answers versus 55 %** for raw text output. Without them, Haiku sometimes wrapped its answer in backticks or re-indented the first line. The closing tag also tells us when to stop streaming. This approach comes from Sourcegraph Cody, which first used Claude Instant for completion.

### Resilience

- One turn is sent at a time, so the order is deterministic.
- A healthy process answers an interrupt in ~10 ms. If it ignores one for 3 s, or a turn gets no result after 20 s, the process is killed and replaced, and the pending prompts are replayed.
- Crashes, authentication errors and rate limits put the engine in a short back-off.
- When the CLI reports that your subscription limit is reached, automatic suggestions pause by themselves.
- Environment variables from a parent Claude Code session are stripped, so the worker isn't mistaken for a sub-session.

## Benchmark

22 fill-in-the-middle cases in 6 languages (TypeScript, JavaScript, Python, Go, Rust, Java), run through the real `claude` binary with the exact same code path as the extension:

| Category | Exact | Mean similarity |
|---|---|---|
| line | 5/8 | 0.89 |
| mid-line | 3/4 | 0.75 |
| block | 4/7 | 0.83 |
| cross-file | 3/3 | 1.00 |
| **Total** | **15/22 (68 %)** | **0.86** |

Of the 7 non-exact answers, 5 are correct code that differs from the (arbitrary) expected answer, and 2 only miss a trailing `;`. Cross-file snippets matter: without them, only 1 of the 3 cross-file cases was right, because the model invented method and field names.

Median latency is **1.4 s to first token and 1.6 s total** (p90 ~2.5 s). Prompt size (1.5 k to 14 k characters) has no measurable effect: API variance dominates. Dedicated tools such as Supermaven or Zed's Zeta reach 100–300 ms with small specialised models on their own infrastructure. That is out of reach for a general-purpose model behind a CLI. So the cache, in-flight reuse and early stop aim at **avoiding** requests rather than making them faster.

## Things to know

- **Shared quota.** Suggestions use your subscription quota, the same one as Claude Code and claude.ai. Haiku is the cheapest model, but an intense typing session can mean hundreds of requests of ~1–3 k tokens each. To use less, you can:
  - raise `souffleur.debounceMs`;
  - pause automatic suggestions from the status bar;
  - set `souffleur.autoTrigger: false` to get suggestions only on demand.
- **Privacy.** The text around the cursor, and snippets from other open files, are sent to Anthropic through your account, just like with Claude Code. Add your sensitive patterns to `souffleur.excludeFiles`.
- **Terms of use.** The extension runs the **unmodified** `claude` binary, logged in with **your own** subscription. The Claude Code [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page explicitly allows this. Souffleur never reads, copies or forwards your OAuth credentials, and it does **not** extract the token to call the API directly. That would be faster, but it is exactly what the terms forbid. The extension is meant for **personal use**: redistributing it as a product that offers Claude.ai login to third parties is not allowed by Anthropic.
- **Windows.** You may need to set `souffleur.claudePath` (to `claude.exe`).

## Development

```bash
npm install
npm run build               # esbuild bundle -> dist/extension.js
npm run test:unit           # 59 node:test tests against a fake claude binary (no quota used)
npm run test:integration    # 10 tests in a real VS Code (throwaway profile)
# options: VSCODE_EXECUTABLE=/usr/share/code/code (reuse an installed VS Code),
#          SOUFFLEUR_E2E_REAL=1 (adds one end-to-end test with the real claude),
#          headless: prefix with `xvfb-run -a`
npm run bench               # quality/latency benchmark with the real claude (uses quota)
```

The fake binary (`test/fixtures/fake-claude.mjs`) reproduces the observed protocol: streaming, interrupts, `/clear`, errors, crashes, and even a process that ignores interrupts.

### Project layout

```
src/
  extension.ts            activation, commands, settings, status bar
  provider.ts             InlineCompletionItemProvider adapter (VS Code)
  statusBar.ts            state, last latency, counters, quota
  core/                   VS Code-independent logic (testable in Node)
    completionService.ts  request lifecycle (cache, in-flight reuse, debounce)
    claudeWorker.ts       driver for one `claude` process (stream-json)
    engine.ts             process pool, warm-up, idle shutdown
    prompt.ts             system prompt and user message
    postprocess.ts        answer extraction and clean-up, early stop
    cache.ts, multiline.ts, snippets.ts, text.ts, resolveBinary.ts
test/unit, test/integration, test/fixtures/fake-claude.mjs
bench/                    FIM cases, benchmark script, raw results
docs/                     research, architecture, benchmark (in French)
```

## Further reading (in French)

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): architecture, the `stream-json` protocol as observed, design choices.
- [docs/RECHERCHE.md](docs/RECHERCHE.md): how Copilot, Cody, Continue, llama.vim, Zed and Cursor do it, and what Souffleur borrows from each.
- [docs/BENCHMARK.md](docs/BENCHMARK.md): full benchmark methodology and per-case results.

## License

[MIT](LICENSE)
