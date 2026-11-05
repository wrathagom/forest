---
name: forest-yaml
description: Create a forest.yaml lifecycle file for a project so Forest can start, stop, and health-check it. Use when asked to add a forest.yaml, add start/stop/health commands for Forest, or set up project lifecycle for a repo shown in Forest.
---

# Create a forest.yaml File

Write a `forest.yaml` at a project's repo root so [Forest](https://github.com/wrathagom/forest-public)
can launch, stop, and health-check it from the project page.

## File Format

`forest.yaml` has four main keys (plus an optional `start_period`). `start`, `stop`, and `health` are each a **single
shell command** run from the project directory; `url` is a plain link, not a
command:

```yaml
# forest.yaml
start:  docker compose up -d          # required for a Start button
stop:   docker compose down           # required for a Stop button
health: curl -fsS localhost:3000/up   # optional; exit 0 = healthy, nonzero = errors
url:    http://localhost:3000         # optional; quick-link shown while the app is up
```

- `start` — required for a **Start** button. Should launch the project and
  return promptly (background/detached, not a foreground process that blocks).
- `stop` — required for a **Stop** button. Should tear down what `start` brought
  up.
- `health` — optional. Exit `0` = healthy, nonzero = errors. Forest only runs it
  on a project it already considers "up", so it judges health, it doesn't start
  anything.
- `start_period` — optional, a number of seconds (default `15`). For that long
  after a successful Start, a failing `health` shows **starting** rather than
  errors, so a booting app isn't flagged as broken. A passing check shows healthy
  immediately. Set it only if the app routinely takes longer than ~15s to answer
  its health check (big Docker stacks, JVM apps); `0` turns it off. Unlike the
  other keys it's a bare number, not a command. Sections accept it too.
- `url` — optional. The primary link to open the running app, e.g.
  `http://localhost:3000`. Forest shows a quick-link to it (in the project panel
  and on the dashboard card) only while the app is up. It runs nothing — it's
  just a convenience link.

Emit only the keys that actually apply to this project. A file with just
`start` + `stop` is fine; so is one with all four.

## Quoting: this is a YAML file, not a shell script

Each command is a YAML *string*. YAML gives special meaning to a value that
**begins** with one of `[` `{` `>` `|` `&` `*` `!` `%` `@` `#` `?` `:` `-`, a
backtick, or a quote — so a command starting with one of those breaks the parse,
and a single broken value invalidates the **whole file**, so Forest sees no
config and shows no controls. The classic trap is a `[ … ]` test:

```yaml
# ✗ BROKEN — YAML reads `[ -f .forest/pid ]` as a flow sequence, then chokes
stop: [ -f .forest/pid ] && kill "$(cat .forest/pid)"

# ✓ FIXED — single-quote the value
stop: '[ -f .forest/pid ] && kill "$(cat .forest/pid)"'
```

Rules of thumb:

- If a command **starts** with any special character above, wrap the whole value
  in **single quotes**. Single quotes (not double) are safest because commands
  routinely contain double quotes and `$( … )`, which single quotes pass through
  literally.
- A `>` or `|` **mid-value** (e.g. `… >/dev/null`) is fine unquoted; only a
  *leading* special character is the problem — but quoting is never wrong, so
  when in doubt, quote.
- After writing the file, sanity-check that it parses:
  `bun -e 'console.log(Bun.YAML.parse(require("fs").readFileSync("forest.yaml","utf8")))'`
  — it should print an object with your keys, not throw.

## Named sections (independent start/stop/link)

A project can have several things worth starting, stopping, or linking to
independently. Add a `sections:` map — each entry takes the **same** keys as
the top level (`start`, `stop`, `health`, `url`) and runs on its own:

```yaml
# forest.yaml
start:  godot --editor .          # top-level = the editor
stop:   pkill -f "godot --editor"

sections:
  game:
    start:  godot .
    stop:   pkill -f "godot ."
    url:    http://localhost:8060
    health: pgrep -f "godot ."     # gives this section a status chip
```

- Each section gets its own Start / Stop / Open buttons in the project panel.
- A section shows a live **status chip** (`healthy`/`stopped`, or `starting`
  during its `start_period`) only if it has a
  `health` command — that's the only way Forest can tell a section is up, since a
  running process can't be attributed to a specific section. A section without
  `health` is a launcher: it still runs and shows its last output, just no chip.
- The single **Enable lifecycle** toggle covers the whole file, sections
  included. Emit `sections` only when a project really has separate lifecycles;
  a plain top-level `start`/`stop` is still the common case.

## Security: the file is inert until enabled

Forest scans **every** repo under the user's scan root, so a discovered
`forest.yaml` runs nothing until the user clicks **Enable lifecycle** on that
project's page. After creating the file, tell the user to click *Enable
lifecycle* to activate it — don't imply it works the moment the file exists.

## Instructions

1. **Inspect the repo** to find how it really starts and stops — don't guess.
   Check, in rough order of preference:
   - `docker-compose.yml` / `compose.yaml` → `docker compose up -d` /
     `docker compose down`.
   - `package.json` scripts (`dev`, `start`) → `npm run dev` / the matching
     runtime. There's often no clean stop command for a foreground dev server —
     prefer Compose or a Procfile-style runner when one exists.
   - `Makefile` targets (`up`/`down`, `start`/`stop`, `run`) → `make up` /
     `make down`.
   - `Procfile` → a process runner the repo already uses.
   - A bare binary or `bun`/`node`/`python` entrypoint → run it detached for
     `start`, and `pkill -f <pattern>` for `stop`.

2. **Pick a cheap health check** (only if one is obvious):
   - An HTTP service → `curl -fsS localhost:PORT/health` (or the app's real
     ready path — check the routes; fall back to `localhost:PORT/`).
   - No HTTP surface → `pgrep -f <process pattern>`.
   - Nothing cheap to probe → omit `health` entirely.

3. **Write `forest.yaml`** at the repo root with the keys you could fill in.
   Keep each command to a single line, and **single-quote any command that
   begins with a YAML-special character** (see _Quoting_ above) — an unquoted one
   breaks the whole file and Forest will show no controls.

4. **Tell the user to click _Enable lifecycle_** on the project's Forest page to
   activate it.

## Examples

### Docker Compose

```yaml
# forest.yaml
start:  docker compose up -d
stop:   docker compose down
health: curl -fsS localhost:8080/healthz
url:    http://localhost:8080
```

### Node / Bun HTTP server

```yaml
# forest.yaml
start:  bun run start &
stop:   pkill -f "bun run start"
health: curl -fsS localhost:3000/
url:    http://localhost:3000
```

### Go binary

```yaml
# forest.yaml
start:  ./bin/app &
stop:   pkill -f "./bin/app"
health: pgrep -f "./bin/app"
```
