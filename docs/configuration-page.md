# The configuration page

[Back to the README](../README.md)

![The configuration page with a key selected](images/configuration-page.png)

The deck on the left is what the deck is showing at that moment, key for key,
and the panel on the right edits whichever key is clicked. The two pictures
here were taken against the in memory stand in deck rather than the hardware,
which is why the header says so; the page is the same either way.

With the daemon running, open the page in its own window:

```bash
.venv/bin/python -m deckplate gui
```

It uses pywebview, which wraps the browser engine the machine already has:
WebView2 on Windows 11 and WebKitGTK on Mint. On Mint install the bindings
once:

```bash
sudo apt install python3-gi python3-gi-cairo gir1.2-gtk-3.0 gir1.2-webkit2-4.1
```

Those are apt packages, so the environment has to have been created with
`--system-site-packages` for pywebview to find them. If the window never
appears and the page opens in the browser instead, that is almost always
why: check `include-system-site-packages` in `.venv/pyvenv.cfg`. There is no
equivalent step on Windows, where WebView2 is part of the system rather than
a Python package.

If pywebview is missing or the window cannot open, the same page opens in
the normal browser, and `gui --browser` does that on purpose. Either way it
is the same HTML at `http://127.0.0.1:8765/`, so it looks the same on both
platforms.

The page shows the deck as it really is, with the tiles the panels are
showing and a flash when a real key is pressed. Click a key to set its
label, picture and action. The action is chosen from a window of tiles,
each with a drawing and a line saying what it does, grouped and searchable,
rather than from a list of names:

![The window for choosing what a key does](images/action-chooser.png)

Click a strip panel to choose clock, date, weather or a picture. Keys for
the hotkey, sequence and hold actions are captured rather than typed: click
Capture and press them. Click a captured
key to remove it. For keys the browser cannot see, such as media keys,
"type it instead" opens a text box that takes the names listed in
[hotkeys and programs](configuration.md#hotkeys-and-programs). Drag
a key to another position to move it, or onto another key to swap them.
Double click a page tab to rename it and drag tabs to reorder them.
Uploaded pictures are kept in an `images` folder next to the config file.
The built in theme icons are chosen from the gallery behind "Choose from a
theme", never from the dropdown, which lists uploads only. A theme icon the
icon tool once wrote into the images folder under its old `sc-<id>.png`
name is recognised by that name (the theme's manifest declares the prefix),
kept out of the dropdown and the pictures list, and left on disk; a key that
still names one draws it as before.
Pages are tabs; double click one to rename or delete it. The list button at
the left of the header slides in a pages list: every page with how many keys
it has and when it was last edited, a search box that finds pages by name and
keys by label, action or the page they switch to (a key in the results shows
its page and selects it), and a sort by deck order, name, last edited or last
shown. The button at the right of the header slides the editor in and out the
same way. Neither moves by itself: a key clicked while the editor is away
puts a dot on its button instead. The page remembers which are open.
A panel showing the
weather has the weather place (with a search) and units in its own editor.
The cog in the header opens the settings window for what applies to the
whole deck: brightness at start, idle sleep, the deck wide background, the
strip panels' visible area, the pictures folder with what uses each picture
and a Delete for the unused ones, the tray icon, and where the API listens. They are
in six sections chosen from a list down the left of the window: Deck, Presses,
Pages, Pictures, Media centre and Application. Every change
saves a moment after you make it and the deck updates at once; Undo (or
Ctrl+Z outside a text field) steps back.

One thing to know: the page rewrites the config file from its own copy, so
comments you added by hand are not kept. The file stays hand editable
between visits and the daemon still reloads it live.

While the daemon runs it puts a Deckplate icon in the system tray, with Open,
which starts the configuration window exactly as the desktop icon does, and
Quit, which stops the daemon. It is on by default under `[tray]` in the config
and the tick under Tray icon in Settings turns it off or on without a restart.
It needs the `pystray` package, installed with `pywebview` above, and on a
Linux desktop with an indicator tray the typelib it sits in:

```bash
sudo apt install gir1.2-ayatanaappindicator3-0.1
```

Without a tray, or without pystray, the daemon says so once in its log and
runs as before.
