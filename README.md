![Deckplate](docs/images/banner.png)

# Deckplate

A small driver and controller for the SOOMFON Stream Controller, a 15 key LCD
macro deck (a Mirabox Stream Dock 293S underneath). It replaces the official
Windows only software with one that runs on Linux Mint and Windows, and does
the basics well: pictures on keys, a clock, the weather, hotkeys and
launching programs.

![A deck running the space sim example](docs/images/space-sim.png)

## What it does

- Pages of keys with pictures, labels, animations and actions: hotkeys,
  typed text, programs, web calls, volume, windows, timers, counters and more.
- A display strip with the clock, the date, the weather, what is playing or
  the state of the machine.
- Keys that watch your home lab: a NAS, a Pi-hole, WLED lights, Kodi, or any
  web address, with a lamp in the corner.
- A configuration page that edits everything live, in its own window.
- Thirteen icon themes drawn for the deck, and six ready made setups.

## Wrist Console

One of the themes: a wrist worn computer from a retro future, in green
phosphor with scan lines.

![A deck in the Wrist Console theme](docs/images/wrist-console.png)

And some of its keys move:

![The Wrist Console animated keys playing](docs/images/wrist-console-animated.gif)

All thirteen themes are in [docs/themes.md](docs/themes.md).

## Quick start

Python 3.11 or newer.

```bash
python3 -m venv --system-site-packages .venv
.venv/bin/pip install -r requirements-dev.txt
sudo ./deploy/install-udev.sh
.venv/bin/python -m deckplate run
.venv/bin/python -m deckplate gui
```

The udev rule is for Linux only; unplug and replug the deck once after it.
The first run writes a config file and says where it is. Full instructions,
Windows included, are in [docs/install.md](docs/install.md).

## Documentation

| File | What is in it |
| --- | --- |
| [Installing and running](docs/install.md) | setting up, the desktop launcher, Windows |
| [The configuration file](docs/configuration.md) | every setting and every kind of key |
| [The configuration page](docs/configuration-page.md) | the editor window and the tray icon |
| [Icon themes](docs/themes.md) | every shipped icon |
| [Example setups](docs/examples.md) | six complete configurations, pictured |
| [Reference](docs/reference.md) | commands, the local API, the key layout, the protocol |
| [Working on Deckplate](docs/development.md) | the code, building and packaging |
| [Hardware safety](docs/hardware-safety.md) | read this before touching a deck |

## Safety rule for the deck

The daemon only ever sends seven proven commands. Two gates in the code
refuse anything else, and the daemon never opens them. On 10 September 2026
an experiment outside those seven left a deck unable to start, so read
[docs/hardware-safety.md](docs/hardware-safety.md) before changing anything
that talks to the hardware.

## Credits and licence

The protocol was worked out by the community around the mirajazz library and
the OpenDeck akp153 plugin, and confirmed here on real hardware.

[GPL-2.0-or-later](https://www.gnu.org/licenses/gpl-2.0.html)
