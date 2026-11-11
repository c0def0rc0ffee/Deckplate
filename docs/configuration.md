# The configuration file

[Back to the README](../README.md)

The config is documented by its own comments. In short:

- `[deck]` brightness, the idle timeout before the screens turn off,
  `press_flash`, which brightens a key for a moment when it is pressed, and
  `background`, the colour behind every key and panel that has none of its
  own (a key or strip entry may carry its own `background = "#rrggbb"`).
  `long_press_ms` and `double_press_ms` are the two thresholds for second
  actions, and `follow_focus` with `focus_poll_ms` turns on per application
  pages. Both are described below.
- `[weather]` coordinates and units, with `wind_units = "kmh"` or `"mph"`
  for the wind on its own, following `units` when not set. `deckplate
  geocode "Town"` prints the coordinates for a place name. The same coordinates drive
  `night_brightness` in `[deck]`: set it above 0 and the deck dims to that
  level between sunset and sunrise, worked out locally, and comes back to
  `brightness` in the morning.
- `[kodi]` where Kodi's JSON RPC answers (`url`, normally port 8080 and
  `/jsonrpc`) and an optional `token_file` holding `Basic` and the base64 of
  `user:password`, for the `kodi` keys described below. The configuration
  page writes that file for you from a username and password, under
  `~/.deckplate-tokens` with owner only permissions, and stores only its
  path; the password never goes in the config.
- `[strip]` the three right hand panels: `clock`, `date`, `weather`,
  `playing` (what the desktop's media player is playing, read over the
  session bus, or what a Kodi player is playing when written as
  `{ kind = "playing", source = "kodi", url = "http://player:8080/jsonrpc" }`
  with an optional `token_file`, the same two a kodi key carries for a
  player in another room; that player is asked every few seconds on a
  thread of its own. Either way the panel shows the album cover or poster
  the player names, with the title on a band across it, unless the panel
  says `art = false`), `system` (processor temperature, load and memory, read from
  the kernel), `blank` or a picture path. The panels show less than the 95 pixel picture they
  are sent, so `visible_width` and `visible_height` say how much: clock,
  date and weather are drawn to fit that area, and a picture given as
  `{ image = "images/x.png", fit = true }` is shrunk to it instead of
  filling the panel with its edges cut off. Measured at about 79 pixels
  each way on the XF-CN001; `deckplate calibrate-strip` shows framed
  test tiles on the panels to check yours.
- `[[pages]]` may carry `wallpaper = "images/bg.png"`: one picture scaled to
  cover the whole key grid and cut into a slice per key, under every key that
  has no picture or animation of its own, with labels in a band on top. With
  `key_pitch_x` and `key_pitch_y` set in `[deck]` the slices line up through
  the gaps between keys, so the deck shows one continuous picture; without
  them the keys are treated as touching. On the page, the editor shows the
  page's wallpaper whenever no key is selected.
- `[[pages]]` each with `[[pages.keys]]` entries carrying `row`, `column`
  (from the top left), optional `image` and `label` (a label on its own is
  the face of the key: big, wrapped word by word at the largest size that
  fits, so "Request Hangar Access" reads on three lines; with a picture it
  sits in a band along the bottom), an optional
  `animation` such as `{ kind = "pulse", colour = "#4caf7d", speed = 1.0 }`
  with kinds pulse, spinner, wave, rainbow and scroll (an animated GIF as
  the image plays by itself, and a strip panel takes
  `{ animation = { kind = "wave" } }`), and an `action` of type
  `hotkey`, `sequence`, `text`, `launch`, `url`, `request`, `volume`,
  `audio_output`, `window`, `toggle`, `timer`, `stopwatch`, `counter`,
  `page`, `brightness`, `sleep` or `hold`, `multi`. A `sequence` sends several keys
  in order with a `delay_ms` pause between them, for example
  `keys = ["ctrl+l", "h", "enter"]`.
  A `chord` keeps one key down while tapping others, with a random pause
  before each tap between `delay_min_ms` and `delay_max_ms`; the held key
  is never let go until the last tap, for example `hold = "alt"` with
  `keys = ["1", "2", "3"]`.
  A `boost` keeps one key down (`hold = "w"`) while a second (`keys = "shift"`)
  goes on for `on_ms` and off for `off_ms`, over and over, until the deck key
  is pressed again; `on_max_ms` and `off_max_ms` make each phase a random
  length between the two numbers, so a cruise that cycles the afterburner
  does not tick like a clock. `start_ms` and `start_max_ms` hold the first
  key alone before the first boost, and `between = "tab"` taps a third key
  once in each off phase, `between_after_ms` to `between_after_max_ms` into
  it, for a scan ping between boosts. A `repeat` taps a key every `every_ms`.
  A `hold` keeps a key pressed for games that want it held: press the deck
  key once to start and again to let go. Between `hold_min_ms` and
  `hold_max_ms` later it lets go for a random moment between `release_min_ms`
  and `release_max_ms`, then presses again, so it does not look like a key
  taped down. The key shows a green mark while it is held.

## Typing text

A `text` action types a piece of text into whatever has focus:

```toml
action = { type = "text", text = "gg wp", enter = true }
```

The text is sent as written, so `ctrl+c` here types those six characters
rather than copying, and a line break in the text presses enter. `enter`
presses enter afterwards, and `delay_ms` puts a pause between characters
for a program that drops fast typing, such as a game's chat box or a remote
desktop. Empty text with `enter` just presses enter.

## Calling a web address

A `request` action calls an address without opening a browser, which is how
a key reaches anything with an HTTP API: Home Assistant, OBS through its
websocket bridge, a home grown script behind a web server.

```toml
action = { type = "request", url = "http://192.0.2.10:8123/api/services/light/toggle",
           method = "POST", body = '{"entity_id": "light.desk"}',
           token_file = "~/.deckplate-tokens/home-assistant" }
```

`method` is GET unless given. `body` is sent as JSON unless a
`Content-Type` in `headers` says otherwise, and `headers` is a table such as
`{ X-Name = "value" }`. Whatever comes back is thrown away; a status of 400
or above is logged as a failure like any other action.

The token never goes in the config file. `token_file` names a file, outside
the config folder and given as an absolute path (`~` is fine), holding just
the token. Its contents are sent as `Authorization: Bearer <token>`; write
the scheme yourself, for example `Basic dXNlcjpwYXNz`, to send anything
else. The file is read on every press, so a rotated token is picked up
without a restart, and nothing in the daemon, the page or the log ever
holds it. Keep the file readable by you alone.

## Keys that remember something

Four action types act on the key they sit on rather than on the PC, and
the key shows what it remembers:

- `toggle` presses alternately run its `on` and `off` actions, either of
  which may be any ordinary action:
  `{ type = "toggle", on = { type = "hotkey", keys = "ctrl+shift+m" }, off = { type = "hotkey", keys = "ctrl+shift+m" } }`.
- `timer` counts down `seconds`: press to start, press again to pause. The
  key shows the time left with a ring that empties, then `0:00` in red for
  ten seconds, and runs its optional `done` action once, for example
  `done = { type = "launch", command = "paplay /usr/share/sounds/freedesktop/stereo/complete.oga" }`.
  A `{ type = "timer", reset = true }` on the key's long press resets it.
- `stopwatch` counts up in the same way; its ring goes round once a minute.
  Holding the key puts it back to zero, with nothing to configure: a
  stopwatch key with no long press of its own is given that reset. Because
  it then has a second action, its press to start arrives when the key comes
  up rather than on the way down. A long press written by hand wins over it,
  and `{ type = "stopwatch", reset = true }` still works anywhere else.
- `counter` adds `step` (default 1, negative to count down) to a count the
  key shows large. `{ type = "counter", reset = true }` puts it back to zero,
  so a long press reset and a double press `step = -1` make a full tally key.

The count or the time takes the place the label normally has: on a key
with a picture it goes in the band along the bottom, on a key without one
it is the face and the key's own label moves into the band. The state is
kept while the daemon runs and cleared when it stops. None of these can be
a step of a multi action.

## The desktop and the home lab

- `stay_awake` keeps the machine from going idle until the key is pressed
  again: `{ type = "stay_awake" }`. It asks the desktop's screensaver not to
  run, as a caffeine program does, which works on X11 and Wayland, and
  every `every_ms` (default a minute) nudges the pointer one pixel and back
  through the X test extension, for programs that watch for input rather
  than the idle timer. `inhibit = false` or `nudge = false` drops either
  half. Under Wayland the nudge reaches X programs only.
- `dnd` holds notifications back until pressed again: `{ type = "dnd" }`,
  through the notification server's inhibit, which Plasma shows as its own
  do not disturb.
- `status` watches a web address and lights the key while it answers:
  `{ type = "status", url = "https://unraid.local/" }`. Asked every
  `every_ms` (default a minute) on a thread of its own; up means a status
  below 400, or, with `expect = "text"`, that the text is in the page.
  `insecure = true` accepts a certificate that does not verify, as a
  firewall's own page has. The press opens the address unless
  `open = false`. The key shows the state as a small lamp in its top right
  corner, green while the address answers, red while it does not and grey
  before the first answer. Give the key an `image_active` or
  `label_active` instead and it swaps its whole face while the address
  answers, with no lamp.
- `weather` draws the current conditions on the key, the glyph, the
  temperature and the wind speed from the same reading as the strip's
  weather panel, and opens a weather site when pressed:
  `{ type = "weather" }` opens a map site at the weather coordinates, or
  `url = "https://..."` names a page of your own. Leave the key without a
  picture; one given wins over the drawn face.
- `system` draws the machine on the key, the processor temperature, load
  and memory as the strip's system panel does, and opens the system
  monitor when pressed: `{ type = "system" }` launches the first of the
  desktop monitors found on the machine, or `command = "..."` names one.
  Leave the key without a picture.
- `wled` draws a WLED light on the key, its own colour behind a lamp with
  the brightness as a bar, polled every `every_ms` (10 s by default), and
  changes it on the press: `{ type = "wled", url = "http://lights.local/",
  do = "toggle" }`, with `do` one of toggle, on, off, preset (with
  `preset = 2`), brighter and dimmer (with an optional `step` out of 255,
  32 by default). The reply to a press updates the key at once. Leave the
  key without a picture, or the picture wins and the active face shows on.
- `pihole` watches a Pi-hole 6: `{ type = "pihole", url = "http://pi.hole/", token_file = "~/.deckplate-tokens/pihole" }`.
  The key draws today's figures, the share blocked large with the queries
  and blocked counts under it, and wears a lamp that is green while
  blocking is on, red while it is paused and grey while the box cannot be
  reached; a key with a picture keeps it and wears only the lamp. The press
  pauses blocking for `seconds` (300 by default) and resumes it on the next
  press, or with `do = "open"` opens the admin page. The credentials file
  holds the web password, or an app password from Pi-hole's settings page,
  alone; the configuration page writes it for you. `insecure = true`
  accepts the box's own certificate over https, and `every_ms` sets how
  often it is asked.
- `synology` watches a Synology NAS over DSM's web API:
  `{ type = "synology", url = "http://nas.local:5000/", account = "deck", token_file = "~/.deckplate-tokens/synology" }`.
  With `show = "space"`, the default, the key draws the free space large
  with a gauge of what is used under it, for every volume together or for
  the one `volume = "volume_1"` names, and the figure and gauge turn red
  past nine tenths full; `show = "load"` draws the processor and memory
  loads as two gauges, and `show = "system"` the model, the system
  temperature, the uptime and the hottest disk. Whatever it shows, the key
  wears a lamp that is green while every volume and disk reports normal
  and there is no temperature warning, red when DSM is reporting trouble
  and grey while the box cannot be reached; a key with a picture keeps it
  and wears only the lamp. The press opens DSM. The credentials file holds
  the account's password alone and the configuration page writes it for
  you; the account cannot have two step verification, so make one for the
  deck if yours does. `insecure = true` accepts the box's own certificate
  over https, and `every_ms` (30 s by default) sets how often it is asked.
- `kodi` sends Kodi a remote control action over its JSON RPC:
  `{ type = "kodi", do = "play_pause" }`, with `do` one of play_pause,
  pause, play, stop, next, previous, up, down, left, right, select, back,
  home, info, context, osd, volume_up, volume_down and mute, or
  `method = "GUI.ShowNotification"` with a `params` table for anything else.
  The player actions find the active player first and do nothing, with a
  log line, when nothing is playing. Where Kodi is comes from `[kodi]`,
  unless the key carries its own `url`, and then an optional `token_file`,
  for a second Kodi in another room: that key talks to its own player and
  the `[kodi]` credentials are not sent to it. Such a key wears the same
  lamp as a status key, green while that player answers, so the keys for
  the player in the other room can be told from the local ones at a glance.

## A lamp on any key

A key may carry
`lamp = { url = "http://player:8080/jsonrpc", token_file = "~/.deckplate-tokens/kodi-other" }`
and wears the status lamp for that address, green while it answers and red
while it does not, whatever its action is. It takes the same `every_ms`,
`insecure` and `expect` as a status key. With `kind = "wled"` the address
is a WLED device's own, as on a `wled` key, and the lamp is green while
the lights are on, red while they are off and grey while the device cannot
be reached, so a key with a picture of a light shows whether the lounge
lights are on. The page key that leads to the
Kodi page can show whether the Kodi in the other room is there, without
being a kodi key itself. A lamp set this way wins over the one a status or
remote kodi action would bring. On the configuration page it is the "A
lamp in the corner" fold on every key.

## A picture of what is playing on any key

A key may carry `playing = { source = "kodi", url = "http://player:8080/jsonrpc", token_file = "..." }`,
or `playing = { source = "local" }` for this machine's own players, the
same three a `playing` strip panel takes. A `kodi` key may leave the `url`
out, `playing = { source = "kodi" }`, and follows the player it talks to,
its own or the one in `[kodi]`. While that player has something on and
names a picture for it, the key's whole face is that picture, cover or
poster, with the lamp still in its corner; the rest of the time the key
looks as it always does. So the page key that leads to the Kodi page shows
the film's poster while the film runs and its own icon otherwise, and a
play key shows what it is playing. Add `label = "band"` for the name on a
caption band along the bottom, the title with the artist or show in
brackets, or `label = "scroll"` for the name sliding along the bottom when
it is too long to fit. On the configuration page it is the "Picture of
what is playing" fold on every key.

## The other face of a key

A key may carry `image_active` and `label_active`, shown in place of its
picture and label while its thing is on: a toggle that is on, a hold, boost
or repeat that is running, Stay Awake or Do Not Disturb while it is held, a
status key while its address answers, a timer or stopwatch that is going, a
mute key while the sound is muted, an output key while its output is the
one in use. The page has both behind "Picture and label while active".

## Sound and windows

- `volume` sets or steps the level, or mutes:
  `{ type = "volume", value = 50 }`, `{ type = "volume", delta = -5 }`,
  `{ type = "volume", mute = "toggle" }` (or `"on"`, `"off"`). Linux uses
  pactl against the default output. Windows needs the pycaw package for the
  level; without it the media keys are used for changes and for mute, and
  the level cannot be set.
- `audio_output` switches the default output: `{ type = "audio_output", device = "headphones" }`
  matches a pattern against the outputs' names, ignoring case, and
  `{ type = "audio_output", cycle = true }` goes to the next one. Playing
  streams move with it on Linux. Windows needs the AudioDeviceCmdlets
  PowerShell module (`Install-Module AudioDeviceCmdlets`).
- `window` acts on another program's window:
  `{ type = "window", match = "firefox", command = "firefox" }` brings the
  first window whose class or title matches to the front, or launches the
  command when there is none. `operation` may also be `minimise`, `maximise`
  or `close`. Linux needs xdotool, and wmctrl to maximise; Wayland cannot do
  any of it. Windows needs nothing installed.

## Second actions

A key may carry `action_long` and `action_double` beside its `action`, each
taking any of the same action types:

```toml
[[pages.keys]]
row = 2
column = 4
label = "Page 2"
action        = { type = "page", page = "next" }
action_long   = { type = "page", page = "Second" }
action_double = { type = "brightness", delta = -20 }
```

The long press action runs the moment `long_press_ms` passes with the key
still down, not when it is let go, so holding a key feels like it did
something; the release then does nothing more. A key with a double press
action cannot know on the first release whether a second press is coming, so
its plain action waits out `double_press_ms` before running. Two presses
inside that window are the double press, and the plain action is dropped
rather than run as well.

That waiting is the whole cost, and it falls only on keys that have a second
action. A key with neither still fires the instant it is pressed, exactly as
before, and `hold` keeps its press to toggle feel. The defaults are 400 ms
for a hold and 300 ms for a double press.

On the configuration page the two live behind "Long press and double press"
under the plain action, folded away unless the key has one. "Try the hold"
and "Try the double" appear beside "Press now" to run each one without
touching the deck.

## Per application pages

With `follow_focus = true` in `[deck]`, a page that gives itself a
`match_window` comes up by itself when a window matching it is in front:

```toml
[[pages]]
name = "Browser"
match_window = "firefox|chromium"
```

It is a regular expression, matched without regard to case against the
focused window's class, the program name and the title, and it is a search
rather than a full match, so `firefox` is enough. Pages are tried in file
order and the first match wins. When nothing matches, the deck goes to the
first page with no `match_window` of its own, so keep one ordinary page for
everything else. Switching page by hand, from a key or from the page, sticks
until the focused window changes: the deck follows the focus when the focus
moves rather than overruling you a fifth of a second later.

The focused window is read five times a second by default (`focus_poll_ms`),
on a thread of its own so the deck's own loop never waits on the desktop.
Linux needs an X11 session with `xprop` installed, which is what Cinnamon on
Mint gives you; Windows uses `GetForegroundWindow`. A Wayland session cannot
be asked which window is focused, so the daemon says so once in its log and
pages stay manual. Reading only: nothing here focuses, moves or closes a
window.

## Hotkeys and programs

Hotkeys use the same names on both platforms (`ctrl+alt+t`, `shift+f5`,
`media_volume_mute`). `ctrl`, `alt` and `shift` are the left hand key; for a
game that tells the sides apart write `alt_r`, `ctrl_r` or `shift_r` (`ralt`,
`altgr`, `rctrl` and `rshift` are accepted spellings), and `alt_l` and so on
name the left one outright. On Linux they are sent through the X test
extension, which is what a game under Wine sees as real keys; pynput and
then xdotool are the fallbacks there, and pynput is the Windows route. Programs can have a `command_windows` or
`command_linux` override beside the shared `command`, so one config file
serves both machines.

## Other deck software

The official SOOMFON app (and OpenDeck or StreamController on Linux) fights
over the deck if both run at once. At start, `run` looks for them and asks
whether to stop them. Set `official_software` in `[deck]` to `stop` or `keep`
to skip the question, or pass `--stop-official` or `--keep-official` for one
run. Without a terminal to ask in, the other software is left alone and a
warning is printed.

Any key press wakes a sleeping deck. If the deck is unplugged the daemon
waits and reconnects.
