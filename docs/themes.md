# Icon themes

[Back to the README](../README.md)

Thirteen icon themes ship with the app. The first five are general:

- "Space Game", the space sim glyphs.
- "Controls", pictures for the actions in
  [the configuration file](configuration.md) (volume, mute, headphones,
  speaker, windows, timer, stopwatch, counter, toggle on and off, camera and
  microphone on and off, play, pause, stop, record, reset, bell, a page and
  the next and previous page, a key sequence and a held key) plus four
  animated ones: a running hourglass, a running stopwatch, an emptying ring
  and a tally counting up. An animated icon is a GIF and plays on the key.
- "Desktop", the everyday things a Linux desktop does: terminal, files,
  home, browser, editor, settings, system monitor, calculator, screenshot,
  lock, log out, power off, restart, suspend, the workspaces either side,
  show desktop, the application menu, search, clipboard, mail, calendar,
  music, video, images, downloads, the bin, wireless, Bluetooth, keyboard,
  printer and software, then the home lab: server, network storage,
  firewall, network, router, VPN, cloud and database, with a film reel and
  a television set for the movie and series libraries, five launchers:
  a game controller, a meeting, a file sync, an assistant and a rocket, and
  three for the desktop keys: a coffee mug for Stay Awake, a struck through
  bell for Do Not Disturb and a remote control for the media centre.
- "Sherbet" and "Lagoon", every Controls and Desktop icon again, repainted
  in bright corner to corner colour sweeps, warm and cool. They are made to
  sit happily beside a gradient desktop icon theme. Each holds the same ids
  as the two flat themes, so a whole setup moves across by changing
  `theme:controls/` or `theme:desktop/` to `theme:sherbet/` or
  `theme:lagoon/`.

Six more are flavoured for kinds of game, each with a finish of its own
as well as its colours. They borrow a mood and nothing else: no game's name,
emblem, logo or creature design is used, and a test keeps real names out of
every theme.

- "Grimdark", gothic war in the far future: skulls, helms, relics, banners,
  fire from orbit, in tarnished gold and crimson with an engraved edge.
- "Wayfarer", friendly planet hopping: oxygen, tethers, rovers, habitats,
  research and power, in suit white and orange with a soft outline.
- "Field Command", a modern strategy war: harvester, refinery, power,
  radar, barracks, tanks, air support and missiles, in sand and olive.
- "Rift", alien crystal and bio tech: shards, rifts, obelisks, tendrils and
  saucers, in violet with a red hot glow.
- "Deep Colony", marines in the dark: a motion tracker (and one that
  sweeps), rifles, flamers, sentries, flares, medkits, and whatever left the
  claw marks, in green phosphor with scan lines.
- "Neon Chrome", neon street tech: optics, chips, breaches, blades, rides
  and creds, in hazard yellow with the signal splitting cyan and pink.

And one more, for everything at once: "Amber Console", an old single
colour terminal, amber on black, the kind a weapons console in an eighties
film ran on. Every picture is pixel art drawn on the display's coarse grid
with one pixel lines. It holds all the Controls and Desktop icons plus a
console set: the words ARMED, SAFE, AUTO, MANUAL, SEARCH, ENGAGED, TEST and
ONLINE as console options, a rounds counter, a pair of gauges, a warning
(and one that flashes), sentry, tracker, ammo and target. Every still comes
twice: `<id>` is the normal face and `<id>-lit` is the same picture in
inverse video, a solid amber block with the picture cut out in black. Give a
toggle the plain one as its `image` and the lit one as its `image_active`
and it lights up when it is on.

And the last: "Wrist Console", the screen of a wrist worn computer from a
retro future, in green phosphor on a dark tube with a glow and scan lines.
It holds every Controls, Desktop and Space Game icon plus a survival set:
the words STATUS, ITEMS, DATA, MAP, RADIO, RADS and ONLINE, a radiation
trefoil, a dose meter, health, a syringe, a canteen, a ration tin, a gas
mask, a compass, an objective flag, a transmitter, a torch and a rank star.
Like Amber Console, every still has a `-lit` twin in inverse video, the way
the screen shows the selected thing. Set `theme = "wrist-console"` under
`[deck]`, or on one page, and the clock, the date, the weather and the
gauges are drawn in the same phosphor to match. Here it is on a deck, with
STATUS and health selected:

![A deck in the Wrist Console theme](images/wrist-console.png)

Some of its keys move. The dose meter's needle swings, the hourglass runs,
the stopwatch ticks, the ring empties and the tally counts up, and any key
can take the Screen shimmer animation, a soft band of light rolling down
its picture like an old screen:

![The Wrist Console animated keys playing](images/wrist-console-animated.gif)

Grimdark, Field Command and Rift share ten strategy commands (attack, move,
halt, guard, repair, sell, rally point, squad, upgrade, build) under the same
ids, each drawn in its own theme's style.

`tools/make_icons.py` draws them all in code, so every one of them is our
own drawing and free to ship.

Everything in the thirteen themes, with the reference each key would use. A blue
dot in the corner marks an animated one, shown here as one frame of its loop:

![Every icon in the shipped themes](images/themes.png)

The sheet is drawn from the themes themselves by `tools/render_themes.py`, so
an icon added to a theme appears in it when the tool is rerun:

```bash
.venv/bin/python tools/render_themes.py -o docs/images/themes.png
```
