# Instructions for AI agents and contributors

This file is written for AI coding agents (Claude Code, Codex, DeepSeek Harness agents and
others) and for people. Read it completely before changing anything. When a rule here conflicts
with a habit or a default, the rule here wins.

## 1. What this repository is

`dsh-open-bots` is a plugin for **DeepSeek Harness**: Host and Client parts in one package. It
gives the Harness lasting bots with their own name, photo, persona, memory, voice and model, each
with a hidden brain that follows the conversation.

- **Before you start:** read [docs/architecture.md](docs/architecture.md). It is the source of
  the design: modules, data, flows, prompt and cache, the `bot_*` tools, security rules, package
  and tests. The brain is in [docs/brain.md](docs/brain.md), memory in
  [docs/memory.md](docs/memory.md), live voice in [docs/voice-mode.md](docs/voice-mode.md).
- **Public repository:** everything committed here may be read by anyone, forever, including
  through git history and forks.

## 2. Hard rules

### You MUST NOT

1. **Commit a secret:** no tokens, API keys, passwords, cookies, private keys or `.env` files,
   and no file copied from a credential vault (for example `~/.dsh/.credentials.yaml`).
2. **Commit personal data:**
   - real account names (other than the repository owner in URLs), e-mail addresses, local
     paths such as `C:\Users\<name>` or `/Users/<name>`;
   - real conversations, session ids, memory contents, names of a real person's bots, or quotes
     of what a real person said;
   - billing amounts of a real account, screenshots of a real account.

   Evidence of manual test runs goes in `verification/`, which is git-ignored and stays local.
3. **Describe the internals of closed products,** or copy material from them.
4. **Edit the Harness application** (`app.asar`, executables, Electron) or rely on its private
   internals when a public extension point exists. Only plugin.
5. **Fix a model.** Each bot uses the model the user chooses, and the code works with any of them.
6. **Add complexity that is not essential:** no CI or hosted automation, no external service, no
   runtime dependency, no extra feature or setting unless the feature cannot work without it.
   Tests and checks are local scripts in plain Node.js. If you believe something is essential,
   ask the maintainer first.
7. **Print, log or return a key value,** even partially. Refer to credentials by name only.
8. **Spend the user's credits** (model calls, voice generation, saved voices) without an explicit
   request.

### You MUST

1. **Write everything in English:** code, comments, docs, commit messages, issues. The text the
   program shows or sends at runtime (interface, prompts, tool messages) is in Brazilian
   Portuguese for now; keep it so unless the change is about language.
2. **Run `npm run check` before every commit.** It scans for secrets and personal data and runs
   the tests.
3. **Not break when the Harness updates:**
   - keep the `engines.dsh` range `>=0.2.1-rc.3 <0.3.0-0`;
   - one sub-plugin per module, each with its own `inject`;
   - public contracts only;
   - a small, tested adapter for anything that is not a contract;
   - stored data has a format version and a migration.
4. **Work on Windows and macOS:** no native modules, no shell commands; paths with `path` and
   `os.homedir`; UTF-8 and both line endings.
5. **Keep the interface light and live:** never require a reload, never block waiting for the
   Host part.
6. **Check whether the Harness already has it** before building: the official packages (their
   READMEs and `lib/`), and reuse them. Build only what is missing.
7. **Keep the user in control of permissions:** a bot only loosens its permission with the user's
   "yes" on screen, and no secret is ever saved to memory.

## 3. Structure

```text
index.js          entry of the Host part: mounts one sub-plugin per module
client.js         entry of the Client part (the interface)
cordis.patch.yml  mounts the Host part in the profile
src/host/         Host modules (roster, model, prompt, memory, tools, brain, voice, api, ...)
src/client/       notes about the interface
src/shared/       what both parts use, such as the data folders
test/unit/        unit tests
test/runtime/     tests against the published Harness (run by scripts/harness.mjs)
test/ensaio/      scripted conversations for the trial runs (invented data)
scripts/          the published Harness for tests, the secret scanner and the trial runs
docs/             design
```

`src/host/README.md` and `src/client/README.md` list each module's responsibility.

## 4. Commands

All in plain Node.js (20.6 or later), the same on Windows and macOS.

| Command | What it does |
|---|---|
| `npm run hooks` | Points git to `.githooks/` (run once per clone) |
| `node scripts/harness.mjs` | Installs the published Harness in `dev/harness/<version>` (outside Git, without install scripts) and runs `test/runtime/` on the minimum `engines.dsh` version and on the newest published one in range. Accepts versions as arguments, or `--local` with `DSH_HARNESS` |
| `npm test` | Unit tests, against the Harness installed by the command above |
| `npm run check` | Secret and personal-data scan of tracked and new (not git-ignored) files, then the tests |
| `node scripts/ensaio.mjs` | Installs the package in a test web profile (a separate `DSH_HOME`, never `~/.dsh`) and starts `dsh web`. With a `.env` at the root (template in `.env.example`), it gives the test profile its route and model; the key reaches the test Harness only through the environment. Runs until stopped |
| `node --import ./test/harness-loader.mjs scripts/ensaio-memoria.mjs` | Memory trial against the model in `.env` (spends a few cents): questions with stored answers and lines with a save/no-save answer key (`test/ensaio/memoria.json`). Fails below 80% |
| `node --import ./test/harness-loader.mjs scripts/ensaio-modelos.mjs` | Measures candidate models for the conversation and the brain directly on the API (spends a few cents), with the keys in `.env` |
| `node --import ./test/harness-loader.mjs scripts/ensaio-ativo.mjs` | The active brain directly on the API (spends under US$ 1): three scripted conversations measuring triage, noise, usefulness, disclosure, memory and cost (`test/ensaio/ativo.json`) Superseded for the brain of the 2026-11-11 direction by `ensaio-cerebro.mjs`: it keeps the earlier prompt and budgets of its own (`test/ensaio/ativo.json`) |
| `node --import ./test/harness-loader.mjs scripts/ensaio-consolidacao.mjs` | The brain's consolidation of a topic on the free NVIDIA route (`NVIDIA_API_KEY`): a made-up topic with repeats, changed states, a day's log, rules and facts that must stay (`test/ensaio/consolidacao.json`) goes to the plugin's own prompt and is applied by its own code on a temporary memory; counts each kind of check, the facts and characters before and after, and the refused items. `ENSAIO_MODELOS=ultra,vl`, `ENSAIO_REPETIR=3` |
| `node --import ./test/harness-loader.mjs scripts/ensaio-cerebro.mjs` | The brain of the 2026-11-11 direction on dynamic conversations (spends cents per conversation): a simulated person led by intentions, the bot on the real persona, memory and board, and the review and check on the plugin's own prompts, review functions and tools (`test/ensaio/cerebro.json`, invented data). Measures each job (covered by the brain or by the bot, and the brain's own share), idle exchanges, the bot's corrections and rules, leaks and cost per role; the brain `sem` is the bot alone, the baseline. Six everyday scripts and four development ones (`dev`, `dev-monorepo`, `dev-incidente`, `dev-arquitetura`). `ENSAIO_PERFIL=nvidia` runs the bot and the person on the free NVIDIA route (Nemotron VL) and the brains `nv-troca`, `nv-sono` and `nv-sem` on Nemotron Ultra, with the key `NVIDIA_API_KEY` |

**Personal data is checked against a private denylist:**
- **Where:** a local file `.private-denylist`, git-ignored and never committed. One literal per
  line, for example your account name, your bots' names, your home folder name and e-mail
  domain. `DSH_PRIVATE_DENYLIST` can name another file.
- **Required to commit.** Without it, the hooks refuse to run: a missing denylist would let
  personal data through silently. If you have nothing personal to protect, create the file with
  only a comment line.
- **What happens:** the scanner refuses any staged file, commit message or commit identity that
  contains one of the terms.

**Commit identity.** Author and committer become public in history. Use your GitHub noreply
address: `git config user.email <id>+<login>@users.noreply.github.com`.

## 5. How a change flows

1. **Diagnose with evidence.** Find the cause in the data, not in a guess: the conversation log
   of the Harness session (read-only), the bot roster, and which side the problem is on (plugin,
   Harness, provider, device). Before saying a provider does not allow something, read its
   current documentation and note the date.
2. **Fix the cause, in the plugin.** A plugin defect is never fixed by tweaking a profile or a
   machine. The plugin does not change a model's configuration in the middle of a conversation.
   When a rule comes from a real case, the comment says the case and the date, without personal
   data. Before a rule, limit, tool or stored field enters the part every bot receives, ask
   whether it is true for any bot, any model, any language and any environment; if it is not,
   it goes to its layer ([docs/layers.md](docs/layers.md)). Name nothing of the user's
   environment (a tool, server, skill or model that is not the plugin's).
3. **Test.** Each fix gets a test that fails without it. When a change depends on a provider,
   prove it on the API with a small call, only when the maintainer asks for calls that spend
   credits.
4. **Review.** The diff goes through a code review by someone (or an agent) who did not write
   it. Each finding is fixed, with a test when it fits, or recorded with the reason it stays.
5. **Document.** The design lives in the doc of its subject, with the version and date. The
   README changes when usage or configuration changes. Local evidence of a manual run goes in
   `verification/` (not committed): what ran, on which version, what the review found and what
   was not verified.
6. **Version and package.** Bump `version` in `package.json` and add the change to
   [CHANGELOG.md](CHANGELOG.md). Build with `npm pack --pack-destination .artifacts` (outside
   Git).
7. **Try it in a real Harness.** On Windows, closing the window only sends the Harness to the
   tray: stop it with `taskkill /F /T /IM "DeepSeek Harness.exe"`, install with the Harness
   command line (`dsh plugin --profile desktop add file:<path>/.artifacts/dsh-open-bots-<version>.tgz`),
   check the new code is in the profile's `node_modules`, and open the Harness again.
8. **Commit and push only when the maintainer asks.** Commit messages follow
   `type(area): what changed`, with the why in the body.

## 6. Conduct

- **Keys:** never in the chat, in code, in a log or in Git. To test, read the key from the vault
  only for the request.
- **Third-party code:** do not copy it unless its license allows. An Apache-2.0 excerpt keeps the
  author's notice and records the change.
- **Long commands** (installs, full test runs, servers) run in the background.
