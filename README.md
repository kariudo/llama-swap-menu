# <img src="docs/icon.svg" alt="" width="38" align="top"> llama-swap Menu

[![CI](https://github.com/kariudo/llama-swap-menu/actions/workflows/ci.yml/badge.svg)](https://github.com/kariudo/llama-swap-menu/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/kariudo/llama-swap-menu)](https://github.com/kariudo/llama-swap-menu/releases/latest)

<img src="docs/screenshots/menu.png" alt="The menu, with one model running and the list of models that can be loaded" width="330" align="right">

A GNOME top bar menu for [llama-swap](https://github.com/mostlygeek/llama-swap).
See what is loaded, load and unload models, and control the service that runs
it, without opening a terminal or a browser tab.

This is an independent project. It talks to a llama-swap server that you run;
it is not part of llama-swap and is not affiliated with it.

- **Status at a glance.** A dot on the icon shows by its colour what the
  server is doing: grey with no model loaded, green with one loaded and idle,
  yellow while one loads, purple while a prompt is read, blue while an answer
  is generated, red when the server cannot be reached. The colour can go on
  the icon itself instead, without a dot. The loaded model's name
  can sit next to it, shortened to a length you choose.
- **Load and unload models** from the menu. The list filters, pins your
  favourites, and scrolls when your configuration is large. A load in progress
  can be cancelled.
- **Capability badges** show what each model is for: tool calling, vision,
  image generation, speech, transcription, embeddings, reranking, and its
  context size.
- **Aliases** give models friendlier names in the menu and the top bar.
- **Service control.** Start, stop and restart the systemd unit (user or
  system) that runs llama-swap. The unit is detected automatically.
- **Live updates** through llama-swap's event stream, with automatic fallback
  to polling.
- **Requests in flight.** Each running model shows how many requests it is
  working on and how long the oldest has run, and whether they are still
  waiting or already being answered. Needs the event stream.
- **Token rates.** Idle models show the generation speed of their last
  request. While the menu is open, llama.cpp models also show their live
  speed, and while they read a long prompt, a progress bar. An experimental
  option, off by default, adds an estimate of the time left; accuracy may be
  low.
- **Activity at a glance.** Optionally, the top bar shows the token speed
  (live, or of the last request), a counter when two or more requests are in
  flight, a pulsing status dot while models work, and how far along a llama.cpp
  model is with a long prompt (as a percentage, or experimentally the time
  left). All of it disappears when the models
  are idle.
- **API key support.** The extension asks for the key when the server needs
  one and keeps it in the GNOME keyring, not in plain-text settings.
- **Shortcuts** to the llama-swap web UI and to its configuration file, in
  your default editor or one you choose.
- **Notifications** when a model is ready, fails to load, or the connection
  changes.

<br clear="right">

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/service.png" alt="The menu with the model list collapsed and the service pill"></td>
    <td width="50%"><img src="docs/screenshots/api-key.png" alt="The dialog asking for the API key"></td>
  </tr>
  <tr>
    <td>Collapsed menu. The bottom pill shows the systemd unit, stops or starts it, and restarts it from the button on its right.</td>
    <td>Asked for when the server needs a key. It is checked against the server before it is stored in the keyring.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/settings-connection.png" alt="The Connection page of the settings"></td>
    <td><img src="docs/screenshots/settings-models.png" alt="The Models list in the settings, with one model's alias and badges popover open"></td>
  </tr>
  <tr>
    <td>Connection settings, with a test that says whether the address and key work.</td>
    <td>Per-model alias and badges. Each model's line says what was detected and whether it was guessed or set by hand.</td>
  </tr>
</table>

## Requirements

- GNOME Shell 51
- A recent llama-swap. Development and testing happen against v278. Servers
  too old to offer the `/api/events` stream are polled instead.

## Install

### From a release

Download `llama-swap-menu@kariudo.dev.shell-extension.zip` from the
[releases page](https://github.com/kariudo/llama-swap-menu/releases), then:

```sh
gnome-extensions install --force llama-swap-menu@kariudo.dev.shell-extension.zip
```

Log out and back in, then enable it:

```sh
gnome-extensions enable llama-swap-menu@kariudo.dev
```

### From source

```sh
git clone https://github.com/kariudo/llama-swap-menu.git
cd llama-swap-menu
make install
```

Log out and back in (GNOME Shell on Wayland only picks up new extension code
at login), then enable it as above.

Building needs `make`, `zip`, `glib-compile-schemas` and, for translations,
`gettext`.

## First run

On first start the extension looks for a systemd unit whose name contains
`llama-swap`. If it finds one it adopts the unit, the address from its
`--listen` option and the file from its `--config` option, so in the common
case there is nothing to set up.

If your server requires an API key, the extension notices and asks for it: a
notification and the menu both offer **Enter API Key**. The key is checked
against the server before it is saved, and it is kept in the GNOME keyring.
You can change or remove it later under **Connection** in the settings
(`gnome-extensions prefs llama-swap-menu@kariudo.dev`), where **Test
Connection** tells you whether the address and key work.

## Settings

| Page | What you can change |
|---|---|
| **Connection** | Server address, API key, TLS verification, request timeout, live updates or polling interval |
| **Appearance** | Position in the top bar, status colour on a dot or on the icon and a legend of the colours, model name next to the icon and its maximum length, compact text, top bar activity (token speed, prompt percentage, experimental prompt time left, request count, pulsing status dot, live update interval), model order, filter field, unlisted models, list height, and per model: an alias, capability badges, pinned and hidden |
| **Behavior** | Which notifications to show, and whether to confirm unloading everything or stopping the service |
| **Service** | The systemd unit and its scope, with detection; the configuration file and the editor that opens it |

An alias only changes the name shown in the top bar, the menu and
notifications. Requests still use the model's id, and the filter matches both.

A custom editor command uses `%f` for the file, for example `code %f` or
`ptyxis -- nvim %f`. Without `%f` the file is appended.

Starting or stopping a **system** unit asks for authentication through the
usual GNOME dialog. User units need none.

## Capability badges

Models in the load list carry small badges for tool calling, vision, image
generation, speech, transcription, embeddings and reranking, plus the context
size. The extension works them out from four sources, most trusted first:

1. **Your choice.** On the Appearance page, each model has a badge button to
   set them by hand.
2. **What the server reports.** llama-swap learns a model's capabilities the
   first time it is loaded (or from `capabilities:` in its configuration).
3. **Asking the model's own server**, once it is running, for backends
   llama-swap cannot read: stable-diffusion.cpp, ComfyUI and OpenAI-style
   speech servers.
4. **A guess** from the model's name and its entry in the configuration file:
   `--embedding`, `--mmproj`, `whisper`, `kokoro`, `comfyui` and the like.

Everything learned from the server or by asking is remembered in
`~/.cache/llama-swap-menu@kariudo.dev/model-details.json`, because llama-swap
forgets it when it restarts. Delete that file to start over.

## How it talks to llama-swap

| Purpose | Request |
|---|---|
| Version | `GET /api/version` |
| Models and their state | `GET /api/events` (stream), or `GET /v1/models` + `GET /running` when polling |
| Requests in flight | `GET /api/events` (`inflight` events; not available when polling) |
| Rates of finished requests | `GET /api/metrics/activity`, after `activity` events |
| Live speed | `GET /upstream/{model}/slots` (llama.cpp only; only while a model is busy: every second with the menu open, otherwise every few seconds if the top bar shows live speed) |
| Prompt progress | `GET /logs/stream/{model}` (llama.cpp only; only while sampling live speed as above and a prompt is being read) |
| Load a model | `GET /upstream/{model}/` |
| Unload a model | `POST /api/models/unload/{model}` |
| Unload everything | `POST /api/models/unload` (falls back to `GET /unload`) |
| Identify a running model's backend | `GET /upstream/{model}/sdcpp/v1/capabilities`, `/system_stats`, `/v1/audio/voices` |

The API key, when set, is sent as `Authorization: Bearer …`.

## Development

```sh
npm install            # ESLint only; the extension has no runtime dependencies
make check             # lint, unit tests, schema validation
make test-integration  # client and monitor against a private llama-swap
make pack              # build/llama-swap-menu@kariudo.dev.shell-extension.zip
make nested            # try it in a GNOME Shell window, without logging out
```

`make nested` starts a second GNOME Shell in a window, with its own profile:
your real settings, extensions and keyring are neither loaded nor changed.
Point it at a server with `make nested ARGS="--server http://127.0.0.1:8080"`
(remembered afterwards) and wipe the profile with `ARGS=--reset`.

The window needs the `mutter-devkit` viewer. Where the host lacks it, as on
image-based systems such as Silverblue or Bazzite, `tools/nested.sh` runs
GNOME Shell from a [distrobox](https://distrobox.it/) named `gnome-devkit`
and creates it on first use. Two things cannot be tested this way: service
control, because the nested session has no user systemd, and your real
keyring, because API keys go to a throwaway one inside the profile.

`make test-integration` starts its own llama-swap on port 19937 with stand-in
upstreams, so it never touches a server you are running. It needs `llama-swap`
and `python3` on the `PATH`.

### Layout

| Path | Contents |
|---|---|
| `extension.js` | Lifecycle, settings wiring, notifications, confirmations |
| `prefs.js` | Settings window (libadwaita) |
| `lib/indicator.js` | Top bar button and menu |
| `lib/keyDialog.js` | Prompt for the API key |
| `lib/configHints.js` | Guesses about models from the llama-swap configuration |
| `lib/detailsCache.js` | Remembered model capabilities |
| `lib/client.js` | HTTP client and event stream (libsoup 3) |
| `lib/monitor.js` | Connection state machine: events, polling, reconnects |
| `lib/service.js` | systemd over D-Bus, unit detection |
| `lib/secret.js` | API key in the keyring (libsecret) |
| `lib/util.js` | Pure helpers, covered by `tests/unit.js` |
| `schemas/` | GSettings schema |
| `icons/` | Symbolic icons |
| `po/` | Translations (`make pot` refreshes the template) |
| `tools/nested.sh` | Nested GNOME Shell for trying changes |

`lib/client.js`, `lib/monitor.js`, `lib/service.js`, `lib/secret.js` and
`lib/util.js` import neither shell nor GTK modules, so they run under plain
`gjs` and are shared by the shell process and the settings window.

### Commits

This project uses [Conventional Commits](https://www.conventionalcommits.org/):
`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `build:`, `ci:`, `chore:`,
with an optional scope such as `feat(menu):`. CI checks pull request commits.

### Releases

1. Update `version-name` in `metadata.json` and commit
   (`chore(release): v0.2.0`).
2. Tag it and push the tag: `git tag v0.2.0 && git push origin v0.2.0`.

The release workflow checks that the tag matches `version-name`, runs the
checks, builds the zip and attaches it to a GitHub release with generated
notes. The same zip is what [extensions.gnome.org](https://extensions.gnome.org/upload/)
accepts; uploading there is a manual step for now.

### Translations

Strings are marked with gettext. Run `make pot`, copy
`po/llama-swap-menu@kariudo.dev.pot` to `po/<language>.po`, translate, and
`make pack` compiles it into the zip.

## License

[GPL-3.0-or-later](LICENSE)

The catalog icon comes from the GNOME Icon Development Kit by Jakub Steiner
and is [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
