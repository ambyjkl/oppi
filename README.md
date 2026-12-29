<p align="center"><img src="assets/oppi-logo.svg" alt="oppi logo" width="160"></p>

# oppi

A [Pi](https://github.com/earendil-works/pi) extension with a leaner system prompt and more useful tool results, for
frontier models in interactive sessions. It wraps Pi's own `bash`, `read`, `edit` and `write`.

This is a hard fork of [huggingface/oppi](https://github.com/huggingface/oppi), which tunes Pi for the Harness
Leaderboard: unattended runs, often with smaller models. The parts specific to that are removed.

## What changes

| | Pi | oppi |
|---|---|---|
| Prompt | Preamble, tool list, rules, Pi documentation | One short preamble. Project context, skills, appended text and other extensions' sections and guidelines stay. A custom prompt (`SYSTEM.md`, `--system-prompt`, a subagent's) is left alone |
| `bash` timeout | None by default | 300 s by default |
| `bash` timeout or abort message | `Command timed out after 300 seconds`, `Command aborted` | Adds up to 20 of the processes that were running, since when, and which ones survived (Linux) |
| `bash` order | Parallel with other calls in the message | Sequential, so bash + read + bash takes effect in order |
| Long `bash` output | Last 2,000 lines / 50 KB | 12,000 chars: 1/3 head, 2/3 tail. Full output in `/tmp/<session id>/tool-output/` |
| Progress bars | Every `\r` frame | Last frame of each line |
| `read` of an image | `Read image file [image/png]` | `Image chart.png [image/png]` |
| `edit` result | `Successfully replaced 2 block(s)` | `Edited f.ts (2 replacements), now at lines 12-18, 40-41.` |
| Failed `edit` | Names the first edit that is not found or matches more than once | Names every one, with the closest lines in the file or the lines of the matches |
| `write` result | `Successfully wrote to f` | Adds line and byte counts |
| Arguments | Exact names | Common aliases too (`file_path`, `cmd`, `old_string`, ...); a missing argument lists every parameter |

Processes, session variables (`PI_SESSION_ID`, ...), live output and structured results for codemode are Pi's own.
As in Pi, a timeout or abort kills the command's whole process group.

`shellPath` and `shellCommandPrefix` from Pi's settings do not apply to oppi's `bash`.

## Use

```bash
pi -e ~/src/oppi/extension/oppi.ts      # one run
pi install ~/src/oppi                   # every session
```

Settings (environment): `OPPI_BASH_TIMEOUT` (seconds, default 300), `OPPI_MAX_OUTPUT_CHARS` (default 12000).

Output files are not cleaned up by oppi.

## Tests

`node --test tests/*.test.mjs` (Node 24) runs against the managed Pi install in `~/.pi/agent/install`; set `OPPI_TEST_PI` to the directory of another
`@earendil-works/pi-coding-agent`. Tested with Pi 1.10.0 and 1.12.0.
