# Installing and running Deckplate

[Back to the README](../README.md)

## Running from source

Python 3.11 or newer.

```bash
python3 -m venv --system-site-packages .venv
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest
.venv/bin/python -m deckplate devices
.venv/bin/python -m deckplate probe
```

`--system-site-packages` is needed on Linux and only there. The configuration
page opens in a real window through PyGObject, which apt installs and pip
cannot, so it sits in `/usr/lib/python3/dist-packages` where an isolated
environment cannot see it. Without the flag everything still works except
that `deckplate gui` quietly falls back to the browser. See [the configuration page](configuration-page.md).

The flag has one side effect worth knowing. System versions of Pillow and
requests now satisfy the requirements, and on Mint those are older than what
this project was built against, so pip leaves them alone. Force them, and
their two HTTPS dependencies, into the environment itself afterwards:

```bash
.venv/bin/pip install --upgrade Pillow requests urllib3 certifi
```

On Windows use `.venv\Scripts\python.exe` instead, and close the official
SOOMFON app first or it swallows every report from the deck. On this machine
the environment lives outside the synced project folder, at
`%LOCALAPPDATA%\deckplate-venv`, so Windows binaries do not sync to Linux.

On Linux the deck's hidraw node is root only until the udev rule is in:

```bash
sudo ./deploy/install-udev.sh
```

Then unplug and replug the deck once.

For a clickable Deckplate on the desktop and in the menu, run
`./deploy/install-desktop.sh` from the unzipped release folder, or from the
source tree after a build. It needs no sudo and installs the program to
`~/.local/bin`. One click starts the daemon if it is not running and opens
the configuration window; the daemon carries on after the window closes and
logs to `~/.local/state/deckplate/run.log`. On Windows the same thing is
`deploy\install-desktop.ps1` from the unzipped release folder, run with
`powershell -ExecutionPolicy Bypass -File`; it installs under
`%LOCALAPPDATA%\Programs\Deckplate` with shortcuts on the Desktop and in the
Start Menu, and the daemon logs to `%LOCALAPPDATA%\deckplate\run.log`.

## Running the deck

```bash
.venv/bin/python -m deckplate run
```

The first run writes a default config and tells you where it is
(`config-path` prints it: `~/.config/deckplate/config.toml` on Linux,
`%APPDATA%\deckplate\config.toml` on Windows). Edit it in any text editor;
the daemon notices the save and applies it live. Put pictures in the
`images/` folder next to it and refer to them by relative path. Every
field is in [the configuration file](configuration.md).

On Linux `deploy/deckplate.service` starts the daemon with your session;
the comments in it say how to install it. The window and the tray icon
need a few apt packages, listed in
[the configuration page](configuration-page.md).
