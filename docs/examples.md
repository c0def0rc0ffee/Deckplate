# Example setups

[Back to the README](../README.md)

Every picture of a deck here and in the README is drawn from the
configuration file beside it by `tools/render_layout.py`, which opens no
device and needs no deck. The pictures of the configuration page are
screenshots of the page itself. Nothing here is a mock up.

Six complete configurations are in `examples/`, each drawn below as the
deck shows it. Copy one over `~/.config/deckplate/config.toml`, or open it
beside your own and take the keys you want. They use the shipped theme
icons only, so none of them needs a picture of yours.

`examples/stream-desk.toml`: microphone and camera as toggles that change
their own picture, the recording controls, a break timer, a counter, the
volume and the output, and a key that brings the broadcaster to the front
or starts it. A second page holds the scene hotkeys.

![The stream desk example on the deck](images/stream-desk.png)

`examples/focus-timer.toml`: the keys that remember something, on one page.
A twenty five minute timer with a sound at the end, a break timer, a
stopwatch, a counter for the tasks finished, and the brightness.

![The focus timer example on the deck](images/focus-timer.png)

`examples/meetings.toml`: mute and camera with their own faces, which
output the sound goes to, the windows a call needs, a stopwatch for how
long it has run, and two sentences typed rather than said.

![The meetings example on the deck](images/meetings.png)

`examples/space-sim.toml`: a cockpit. The ship's systems as toggles that
show which way they are, the gear, the lights and a quantum key held down
until the jump takes, and a second page for what is done out of the seat,
with the run timed and the runs counted. Its first page is the picture at
the top of the README; this is the second.

![The space sim example's second page](images/space-sim-ship.png)

`examples/home.toml`: the keys that reach something over the network rather
than pressing a key on this machine. Lights and a socket through a home
automation box, a music player over its web API, the browser and the
terminal, and a brew timer. It is the one to read for the `request` action
and for keeping the token out of the config file.

![The home example on the deck](images/home.png)

`examples/linux-desktop.toml`: the desktop itself. The terminal, the files,
the browser, the editor, a screenshot, the workspaces either side, the
menu, the settings and the bin, and a second page to lock, sleep, log out,
restart and shut down, where everything but the lock waits for a long press.
Written for Linux Mint with Cinnamon; the keys most likely to differ on
another desktop say what to change.

![The Linux desktop example on the deck](images/linux-desktop.png)

The pictures are drawn from the configuration files themselves by
`tools/render_layout.py`, which opens no device and needs no deck:

```bash
.venv/bin/python tools/render_layout.py examples/meetings.toml -o docs/images/meetings.png --active 0,1 --live "1,4=24:10"
```

`--live` shows a key part way through a count, and `--active` draws one
with its active picture and label, so a picture can show the deck in use
rather than every key sitting idle. The clock, the date and the weather
come from fixed values, so regenerating a picture after a change gives a
clean diff.
