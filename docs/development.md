# Working on Deckplate

[Back to the README](../README.md)

See `REVIEW.md` for the full research and hardware findings and
[gui-review.md](gui-review.md) for why the configuration page is built the
way it is.

## Layout of the code

| Path | Purpose |
| --- | --- |
| `deckplate/protocol.py` | the wire format, pure functions, fully unit tested |
| `deckplate/layout.py` | positions to firmware key numbers and back |
| `deckplate/images.py` | resize, orient and JPEG encode pictures for the panels |
| `deckplate/device.py` | hidapi transport and the `Deck` class |
| `deckplate/config.py` | the TOML config file, validated into dataclasses |
| `deckplate/tiles.py` | pictures with labels, clock, date and weather tiles |
| `deckplate/animations.py` | built in animated effects and animated GIF playback |
| `deckplate/weather.py` | Open Meteo readings with caching, and place name lookup |
| `deckplate/hotkeys.py` | key combination names and the pynput and xdotool backends |
| `deckplate/actions.py` | runs the action behind a key |
| `deckplate/presses.py` | decides whether a press was a press, a hold or a double press |
| `deckplate/focus.py` | reads the focused window, so pages can follow the program in front |
| `deckplate/controller.py` | the daemon loop: render, events, idle sleep, config reload |
| `deckplate/conflicts.py` | finds and stops the official app or other deck software |
| `deckplate/server.py` | the local HTTP API and event stream for the configuration page |
| `deckplate/web/` | the configuration page: one HTML file, one stylesheet, one script, no build step |
| `deckplate/gui.py` | the window around the page (pywebview), with the browser fallback |
| `deckplate/tray.py` | the daemon's icon in the system tray (pystray): open the window, or quit |
| `deckplate/synology.py` | a Synology NAS over DSM's web API: sign in, volumes, load and temperature, polled on a thread |
| `deckplate/cli.py` | the command line |
| `examples/` | complete example configurations, drawn in [examples.md](examples.md) |
| `tools/make_icons.py` | draws the shipped icon themes, stills and animated |
| `tools/render_layout.py` | draws a configuration as a picture of the deck, for the documentation |
| `tools/render_themes.py` | draws every shipped theme icon as one sheet, for the documentation |
| `tools/make_icon.py`, `tools/make_banner.py` | the application icon, and the banner at the top of the README |
| `tests/` | pytest suite, no hardware needed |
| `tools/probe.py` | the original milestone 1 probe, now a wrapper around `probe` |
| `tools/build.py` | the PyInstaller build and platform zip, used by build-zip.sh on Linux and directly on Windows |
| `deploy/` | udev rule and its installer, systemd user unit |

## Building the single file program

Each platform builds its own program with PyInstaller, since PyInstaller
does not cross compile. One Python script does the work on both:

```bash
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python tools/build.py
```

It runs the tests, builds `deckplate` (or `deckplate.exe`), stages it
with an `INSTALL.txt` and, on Linux, the `deploy/` files, then writes
`Deckplate Dist/deckplate-v<version>-<platform>.zip` and mirrors the
same files into `Deckplate App/<platform>/`. The Windows build is about
23 MB and needs nothing installed on the target machine beyond Windows 11's
own WebView2 runtime for the window. The Linux build is about 60 MB because
it carries the GTK bindings for the window; PyInstaller is driven through a
spec written by the script, which limits the GTK data to the stock theme
(without that it bundled every icon theme on the machine, 1 GB of cursors).

## Packaging

`./build-zip.sh` (Linux) is the packaging convention's entry point. It runs
the tests, moves the build number in `VERSION` on, stamps it into
`pyproject.toml` and the package, calls `tools/build.py` for the Linux
program and its Dist zip and App mirror, and writes
`Deckplate Git/deckplate-v<version>-src.zip`, the full source tree as
pushed to GitHub. Pass `--no-bump` to ship `VERSION` as it stands. The
Windows zip is built on the Windows machine with `python tools\build.py`.

## Working with no deck

Working on the software with no deck to hand: `FAKE_DECK_WHEN_ABSENT` at the
top of `deckplate/device.py` makes `run` drive a fake deck in memory when
none is plugged in, so the daemon and the configuration page work without
hardware. It is the real `Deck` class over a transport that goes nowhere, so
the same protocol code and the same safety gates run. The daemon says
`NO HARDWARE` in its log and the page shows "Fake deck" as the device. It is
a constant in the code on purpose, with no config key or flag, and
`tools/build.py` refuses to build while it is on.
