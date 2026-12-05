"""<summary>
The TOML config file: read it, validate it, hand back plain dataclasses.
</summary>
<remarks>
The file lives in the per user config directory unless a path is given:
Linux   ~/.config/deckplate/config.toml
Windows %APPDATA%\\deckplate\\config.toml

Relative image paths are resolved against the directory the config file is
in, so a config folder with an images/ subfolder next to it moves as a unit.

Everything is validated at load and nothing is validated later. That is the
rule the whole module is built around: by the time a Config exists, every
colour parses, every key combination is spellable, every regular expression
compiles and every page a key jumps to is a page that exists. A typo is then
reported once, with the place in the file it came from, instead of failing
silently on a key press hours later when nobody is watching the log.

Every dataclass here is frozen. Config is read on one thread and used on
several, and a settings object that could be edited in place would let one
of them change what another is halfway through drawing. Reloading builds a
whole new Config rather than mutating the old one.

The document form near the bottom is the same config as plain dicts and
lists, which is what the configuration page edits. It is not a second model:
it round trips through <see cref="document_from_config"/> and
<see cref="to_toml"/>, and the tests hold the two ends together. Writing
TOML needs the small emitter at the end of this file because the standard
library can only read it.
</remarks>
"""

from __future__ import annotations

import os
import re
import shutil
import sys
import tomllib
from datetime import datetime
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import themes

APP_NAME = "deckplate"
ROWS = 3
KEY_COLUMNS = 5
STRIP_ROWS = 3
STRIP_TILE_KINDS = ("clock", "date", "weather", "playing", "system", "blank")
# Where a playing panel reads from: the desktop's own players over the
# session bus, or a Kodi player at an address of its own.
PLAYING_SOURCES = ("local", "kodi")
# What a key's lamp watches: a web address that answers (or a tcp://host:port
# that accepts a connection), a WLED device whose lights are on, or the other
# lamps on a page.
LAMP_KINDS = ("web", "wled", "page")
# How a key that follows a player names what is playing over the picture:
# not at all, on a band along the bottom, or scrolling along the bottom.
PLAYING_LABELS = ("none", "band", "scroll")
ACTION_TYPES = ("hotkey", "sequence", "chord", "hold", "boost", "repeat",
                "text", "launch", "url", "request", "page", "brightness", "sleep", "multi",
                "toggle", "volume", "audio_output", "window", "timer", "stopwatch", "counter",
                "stay_awake", "dnd", "status", "kodi", "weather", "system", "wled", "pihole", "synology",
                "homeassistant")
# The toggling desktop actions: like a hold they run until pressed again,
# so they cannot be a step of another action either.
DESKTOP_TOGGLES = ("stay_awake", "dnd")
STATUS_EVERY_RANGE = (5_000, 3_600_000)
NUDGE_EVERY_RANGE = (1_000, 3_600_000)
KODI_URL_DEFAULT = "http://127.0.0.1:8080/jsonrpc"
WIND_UNITS = ("kmh", "mph")
# Actions that act on the key they sit on rather than on the PC, and so need
# to know their position: the controller runs these itself. None of them can
# be a step of another action, because a step has no key of its own.
POSITIONAL_ACTIONS = ("toggle", "timer", "stopwatch", "counter")
# The parameters that hold one nested action: a toggle's two halves and a
# timer's done. Walked wherever a multi action's steps are walked.
NESTED_ACTION_KEYS = ("on", "off", "done")
CHORD_DEFAULTS = {"delay_min_ms": 50, "delay_max_ms": 200}
SEQUENCE_MAX_DELAY_MS = 10_000
SEQUENCE_DEFAULT_DELAY_MS = 100
HOLD_MAX_MS = 600_000
HOLD_DEFAULTS = {"hold_min_ms": 3000, "hold_max_ms": 8000, "release_min_ms": 150, "release_max_ms": 600}
# How long a hotkey may be held down before it is let go. Zero is a plain tap,
# which is what a hotkey has always been.
HOTKEY_MAX_HOLD_MS = 10_000
# Boost: one key held down the whole time while a second cycles on and off.
# on_ms and off_ms are the shortest each phase lasts; on_max_ms and
# off_max_ms, when given, make each phase a random length up to them, so the
# rhythm is not a metronome. Left out, they equal the minimums and the phase
# is fixed, which is what every boost written before them means.
BOOST_DEFAULTS = {"on_ms": 10_000, "off_ms": 12_000}
# A boost may also build up first, holding its key alone for start_ms to
# start_max_ms before the first on phase, and may tap a third key, between,
# a random between_after_ms to between_after_max_ms into each off phase: a
# scan ping while cruising, with the afterburner off.
BOOST_START_DEFAULT_MS = 0
BOOST_BETWEEN_AFTER_DEFAULT_MS = 1_000
# Repeat: tap a key, wait, tap it again, until it is switched off.
REPEAT_DEFAULT_EVERY_MS = 30_000
# Text: the longest pause allowed between typed characters.
TEXT_MAX_DELAY_MS = 1_000
# Request: the verbs a key may send, and how long it may wait for the answer.
REQUEST_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
REQUEST_DEFAULT_TIMEOUT_S = 10
REQUEST_TIMEOUT_RANGE = (1, 120)
# Volume: pactl allows above 100, Windows does not; the config allows the
# larger range and the Windows backend clamps.
VOLUME_RANGE = (0, 150)
VOLUME_DELTA_RANGE = (-100, 100)
MUTE_MODES = ("toggle", "on", "off")
# Window actions a key may do to the window it names.
WINDOW_OPERATIONS = ("focus", "minimise", "maximise", "close")
# Timer: one second to a day. Counter: how far one press may move it.
TIMER_RANGE = (1, 86_400)
COUNTER_STEP_RANGE = (-1000, 1000)
# The border a key carries while its toggling action runs.
MARK_STYLES = ("auto", "steady", "blink", "none")
MARK_DEFAULT_FLASH_MS = 500
MARK_FLASH_MIN_MS = 100
MARK_FLASH_MAX_MS = 5_000
PAGE_TARGETS = ("next", "previous")
# The second action thresholds, in milliseconds. See deckplate/presses.py for
# what each one means and why a long press fires while the key is still down.
LONG_PRESS_DEFAULT_MS = 400
LONG_PRESS_RANGE = (120, 5000)
DOUBLE_PRESS_DEFAULT_MS = 300
DOUBLE_PRESS_RANGE = (100, 2000)
# How often the focus watcher asks the desktop which window is in front.
FOCUS_POLL_DEFAULT_MS = 200
FOCUS_POLL_RANGE = (50, 5000)
# Key pitch: centre to centre distance between neighbouring keys, in pixels of
# the key's own image, so a 95 px key whose centres are 1.5 keys apart has a
# pitch of 142. Measured on the deck with calibrate-grid; unknown until then.
KEY_PITCH_RANGE = (60, 400)
DEFAULT_CONFIG_RESOURCE = Path(__file__).with_name("default-config.toml")


class ConfigError(ValueError):
    """<summary>
    Something in the config file is wrong, with the place it came from named.
    </summary>
    <remarks>
    The message is written to be read by the person who edited the file, not
    by a developer, so it always names the table or the key it is complaining
    about and never carries a traceback into the interface. Raised for a file
    that cannot be read as well as for one that parses but says something
    impossible, because the user does not care about the difference.
    </remarks>"""

    pass


def config_dir() -> Path:
    """<summary>
    The per user folder the config file and its images live in.
    </summary>
    <returns>A path that may not exist yet. Nothing is created here.</returns>
    <remarks>
    Honours XDG_CONFIG_HOME on Linux and APPDATA on Windows, and falls back
    to the home folder when neither is set, which happens under a service
    account with a stripped environment. Reads the environment on every call
    rather than caching, so the tests can point it somewhere temporary.
    </remarks>
    """
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home())
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return base / APP_NAME


def default_config_path() -> Path:
    """<summary>
    Where the config file is looked for when no path was given.
    </summary>
    <returns>The config.toml inside <see cref="config_dir"/>, existing or not.</returns>
    """
    return config_dir() / "config.toml"


def ensure_config(path: str | Path | None = None) -> Path:
    """<summary>
    Create the config file from the bundled default if it does not exist yet.
    </summary>
    <param name="path">Where to put it, or None for the default location.</param>
    <returns>The path to a file that now exists.</returns>
    <remarks>
    An existing file is never touched, whatever is in it, so this is safe to
    call on every start and is not a repair or an upgrade step. The images
    folder is created alongside it because relative image paths in the config
    are resolved against that folder, and a first run with nowhere to put a
    picture is a confusing place to begin.
    </remarks>
    
    <exception cref="OSError">The folder or the file could not be created.</exception>"""
    target = Path(path) if path else default_config_path()
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(DEFAULT_CONFIG_RESOURCE, target)
        (target.parent / "images").mkdir(exist_ok=True)
    return target


@dataclass(frozen=True)
class Action:
    """<summary>
    One thing a key does, as a type name and a bag of parameters.
    </summary>
    <remarks>
    Deliberately not a class per action type. The parameters are checked
    once, at load, by <see cref="_parse_action"/>, and what a type means is
    the actions module's business, so putting the knowledge in both places
    would mean two sets of rules to keep in step.

    Because of that, everything downstream may assume the parameters for this
    type are present and of the right shape, and reach into ``params`` by name
    without checking. The price is that adding a type means adding its
    validation here as well: an unvalidated type would sail through to the
    actions module and fail on a key press instead of at load.

    Frozen, but ``params`` is an ordinary dict and so is not. Nothing edits it
    after parsing, and nothing should start.
    </remarks>"""

    type: str
    params: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AnimationConfig:
    """<summary>
    A generated animation on a key or a strip tile, rather than a picture.
    </summary>
    <remarks>
    The kind is checked against the animations module at load, so an unknown
    name is refused there and not here. ``fps`` has already been through that
    module's smoothing by the time it reaches this object, so it is what will
    actually be drawn and not what the file asked for. Speed is a multiplier,
    not a duration, and is held between a quarter and four.
    </remarks>"""

    kind: str
    colour: str = "#5c9bde"
    speed: float = 1.0
    fps: int = 20


@dataclass(frozen=True)
class MarkSettings:
    """<summary>
    How a key shows that its toggling action is running.
    </summary>
    <param name="style">"auto" blinks a repeat and holds a steady border for a
    hold or a boost, which is what the two mean. "steady" and "blink" force one
    or the other, and "none" leaves the key alone.</param>
    <param name="colour">The border colour, or None for the built in one.</param>
    <param name="flash_ms">How long each half of a blink lasts.</param>
    <remarks>
    Only the toggling actions have anything to show, so this is ignored on a
    key whose action finishes as soon as it is pressed. A key set to "none"
    still runs its action; it simply gives no sign that it is running, which
    is easy to mistake for the action having failed.

    "none" is read on every key in one more place: a key with an action but
    no picture and no label is normally outlined so it can be seen to be
    live, and "none" takes that outline away as well.

    A short flash_ms costs a redraw and a commit every half cycle, for every
    marked key at once, so the floor is there to stop a page of blinking keys
    filling the USB link with border redraws.
    </remarks>
    """

    style: str = "auto"
    colour: str | None = None
    flash_ms: int = MARK_DEFAULT_FLASH_MS


@dataclass(frozen=True)
class LampSettings:
    """<summary>
    An address a key keeps an eye on, to wear the status lamp for it.
    </summary>
    <param name="url">The address to ask.</param>
    <param name="every_ms">How often to ask.</param>
    <param name="insecure">True to accept a certificate that does not verify.</param>
    <param name="expect">Text that must appear in the body, or "" for any
    answer below 400.</param>
    <param name="token_file">A credentials file whose contents go in the
    Authorization header, or None for no header.</param>
    <param name="kind">"web" asks the address and is green while it answers;
    "wled" reads a WLED device the way a wled key does and is green while
    the lights are on, red while they are off and grey while the device
    cannot be reached. The three web fields mean nothing to a wled lamp.
    "page" watches no address of its own: it sums up the lamps of the keys
    on another page, green while every one is green, red while every one
    is red, amber in between, and grey while none has answered yet.</param>
    <param name="page">For a page lamp, the name of the page whose lamps
    are summed. Filled in from the key's own page action when the file
    leaves it out, so the key that leads to a page watches that page.</param>
    <param name="keys">For a page lamp, the positions on that page that
    count, as (row, column) pairs; empty for every key there that wears a
    lamp.</param>
    <remarks>
    A status key and a remote kodi key wear the lamp for the address they
    act on. A lamp on any other key, a page key that leads to the remote
    player's page say, watches an address the key does nothing else with,
    so the key that opens the Kodi page can show whether that Kodi is there
    without being a kodi key itself. The fields are the status action's,
    with the kodi key's credentials file beside them.
    </remarks>"""

    url: str = ""
    every_ms: int = 60_000
    insecure: bool = False
    expect: str = ""
    token_file: str | None = None
    kind: str = "web"
    page: str | None = None
    keys: tuple[tuple[int, int], ...] = ()


@dataclass(frozen=True)
class PlayingSource:
    """<summary>
    A media player a key follows, to wear the picture of what it is playing.
    </summary>
    <param name="source">"local" for the desktop's own players over the
    session bus, "kodi" for a Kodi player at ``url``.</param>
    <param name="url">The Kodi player's JSON RPC address. None for local,
    and None on a kodi key for the player that key itself talks to, its
    own ``url`` or the one in [kodi].</param>
    <param name="token_file">The Kodi player's credentials file, or None.</param>
    <param name="label">How what is playing is named over the picture:
    "none", "band" for a caption band along the bottom, or "scroll" for the
    name sliding along the bottom when it is too long to fit.</param>
    <remarks>The same three a playing strip panel takes, and the label.
    While the player has something on and names a picture for it, the
    key's face is that picture; otherwise the key looks as it always does,
    so a page key that leads to the Kodi page shows the film poster while
    the film runs and its own icon the rest of the time.</remarks>"""

    source: str = "local"
    url: str | None = None
    token_file: str | None = None
    label: str = "none"


@dataclass(frozen=True)
class KeyConfig:
    """<summary>
    One key on one page.
    </summary>
    <param name="action">What a normal press does.</param>
    <param name="action_long">What holding the key past the threshold does, if
    anything. Optional, and nothing about a key without one changes.</param>
    <param name="action_double">What two quick presses do, if anything.</param>
    <remarks>
    Row and column count from 0 at the top left, never the firmware's key
    number: the layout module is the only place that converts, and mixing the
    two schemes puts every picture on the wrong key.

    Giving a key a long or a double press action changes the timing of its
    ordinary press, because a press cannot be reported as ordinary until the
    thresholds have passed without the other thing happening. A key with
    neither fires the moment it goes down. That is the presses module's
    doing, but it is set off by what is configured here.

    Every field is optional past the position. A key with no picture, no
    label and no action is legal and draws as background, which is how the
    configuration page saves a key the moment it is created.

    ``image_active`` and ``label_active`` are the key's other face, shown
    while its thing is on: a toggle that is on, a hold, boost or repeat that
    is running, a timer or stopwatch that is going, a mute key while the
    sound is muted, an output key while that output is in use. Either may be
    left unset, in which case the ordinary picture or label stays.

    ``lamp`` gives any key the status lamp for an address of the key's own
    choosing; see <see cref="LampSettings"/>. It wins over the lamp a
    status or remote kodi action would otherwise bring. ``playing`` makes
    the key wear the picture of what a player is playing while it plays;
    see <see cref="PlayingSource"/>.
    </remarks>
    """

    row: int
    column: int
    image: Path | None = None
    label: str | None = None
    action: Action | None = None
    animation: AnimationConfig | None = None
    background: str | None = None
    action_long: Action | None = None
    action_double: Action | None = None
    mark: MarkSettings = field(default_factory=MarkSettings)
    image_active: Path | None = None
    label_active: str | None = None
    lamp: LampSettings | None = None
    playing: PlayingSource | None = None

    def actions(self) -> tuple[Action | None, Action | None, Action | None]:
        """<summary>
        The key's three actions together, for walking all of them at once.
        </summary>
        <returns>The plain, long and double actions, in that order.</returns>
        <remarks>
        Any of the three may be None, and usually two of them are. The order
        is fixed and is relied on by the checks that walk every action in a
        config, so do not reorder it.
        </remarks>"""
        return self.action, self.action_long, self.action_double


@dataclass(frozen=True)
class Page:
    """<summary>
    One page of keys.
    </summary>
    <param name="match_window">A regular expression that picks this page when
    the focused window matches it, or None for a page that is only reached by
    hand. Matching is case insensitive and is tried against the window class,
    the process name and the title. Ignored unless [deck] follow_focus is on.
    </param>
    <param name="wallpaper">One picture laid across the whole key grid and cut
    into a slice per key, under every key that has no picture or animation of
    its own. Scaled to cover the grid at the deck's key pitch so it reads as
    continuous through the gaps; without a measured pitch the keys are treated
    as touching.</param>
    <param name="theme">The look for this page's drawn tiles, overriding the
    deck's; see <see cref="DeckSettings"/>. None follows the deck.</param>
    <param name="changed">When the configuration page last edited this page,
    as ISO 8601 text, or None for a page it has never touched. Written by
    the page so its list can be sorted by what was worked on last; the
    daemon reads it, checks it is a date and time, and never sets it.</param>
    <remarks>
    Page names are unique across a config and are how a page action names its
    target, so renaming a page breaks every key that jumps to it. That is
    caught at load rather than on the press.

    ``keys`` is sparse and keyed by (row, column): a position with nothing on
    it is simply absent, not present and empty, so look it up with ``get``
    rather than expecting the full grid. Only the fifteen LCD keys appear
    here; the strip has its own settings because its tiles are a different
    shape and have no press behind them.
    </remarks>
    """

    name: str
    keys: dict[tuple[int, int], KeyConfig]
    match_window: str | None = None
    wallpaper: Path | None = None
    changed: str | None = None
    theme: str | None = None


@dataclass(frozen=True)
class StripTile:
    """<summary>
    One of the three panels in the display only strip down the right.
    </summary>
    <remarks>
    A strip tile is not a key. It takes a picture but has no button under it
    and never reports a press, so it carries no action and never will.

    ``kind`` is one of the live kinds in STRIP_TILE_KINDS, or "image" or
    "animation", and the last two are set by the parser rather than written
    in the file: a tile given an image path becomes an image tile. The live
    kinds are redrawn on their own clock by the daemon, which is why a clock
    tile has nothing else stored on it.

    ``fit`` shrinks the picture to sit inside the visible area instead of
    filling it. The strip shows less of a picture than a key does, and the
    edges are cut off, so a picture with anything near its border wants this.

    A playing tile reads the desktop's own players unless ``source`` is
    "kodi", and then ``url`` is that player's JSON RPC address and
    ``token_file`` its optional credentials file, the same two a kodi key
    carries for a player in another room. ``art`` false leaves the picture
    of what is playing off the panel, for words alone. The other kinds
    leave all four at their defaults.
    </remarks>"""

    kind: str
    image: Path | None = None
    fit: bool = False
    animation: AnimationConfig | None = None
    background: str | None = None
    source: str = "local"
    url: str | None = None
    token_file: str | None = None
    art: bool = True


# The three strip panels show less of the picture than the keys do: the
# panel is narrower than the 95 pixel image and the edges are cut off.
# Measured on Rob's XF-CN001 with `deckplate calibrate-strip` on
# 10 September 2026: a frame 8 px in from the edge just fits, so about 79 px
# of the 95 are shown each way. 78 leaves a little margin.
STRIP_VISIBLE_DEFAULT = (78, 78)


@dataclass(frozen=True)
class StripSettings:
    """<summary>
    The three strip tiles and how much of each panel is actually visible.
    </summary>
    <remarks>
    The visible size is in pixels of the tile's own image, not of the panel,
    and is smaller than the image because the panel crops the edges. It is
    measured per deck with the calibrate-strip command; the default is what
    was measured on the XF-CN001 and is a starting point, not a fact about
    every deck.
    </remarks>"""

    tiles: tuple[StripTile, ...]
    visible_width: int = STRIP_VISIBLE_DEFAULT[0]
    visible_height: int = STRIP_VISIBLE_DEFAULT[1]


OFFICIAL_SOFTWARE_CHOICES = ("ask", "stop", "keep")


DEFAULT_BACKGROUND = "#141c28"


@dataclass(frozen=True)
class DeckSettings:
    """<summary>
    The deck wide settings from [deck].
    </summary>
    <param name="long_press_ms">How long a key must be held before its long
    press action fires.</param>
    <param name="double_press_ms">How long after a release a second press still
    counts as a double press.</param>
    <param name="follow_focus">Whether the deck follows the focused window on to
    the page whose match_window matches it.</param>
    <param name="focus_poll_ms">How often the focused window is checked.</param>
    <param name="key_pitch_x">Centre to centre distance between keys across,
    in pixels of the key image, or None while it has not been measured. With
    key_pitch_y it lets one picture be split over the keys so it reads as
    continuous through the gaps. Found with the calibrate-grid command.</param>
    <param name="key_pitch_y">The same down the columns.</param>
    <param name="night_brightness">The backlight between sunset and sunrise
    at the weather coordinates, or 0 to leave the brightness alone at
    night.</param>
    <param name="theme">The slug of an icon theme whose look the deck's own
    drawn tiles take, the clock, the date, the weather and the gauges, so
    they match that theme's icons; None draws them plain. Only a theme
    whose manifest declares a look is accepted. A page may name its own.</param>
    <remarks>
    These apply to the whole deck and not to one page, so switching pages
    never changes any of them. An action may change the brightness at run
    time, and that change is not written back here: this is what the file
    said, not what the deck is doing now.

    ``sleep_after_minutes`` of 0 means never sleep, not sleep at once. The
    two pitch values are None until somebody runs the calibration, and are
    only meaningful as a pair, which is what <see cref="key_pitch"/> is for.
    </remarks>
    """

    brightness: int = 80
    sleep_after_minutes: int = 0
    official_software: str = "ask"
    press_flash: bool = True
    background: str = DEFAULT_BACKGROUND
    long_press_ms: int = LONG_PRESS_DEFAULT_MS
    double_press_ms: int = DOUBLE_PRESS_DEFAULT_MS
    follow_focus: bool = False
    focus_poll_ms: int = FOCUS_POLL_DEFAULT_MS
    key_pitch_x: int | None = None
    key_pitch_y: int | None = None
    night_brightness: int = 0
    theme: str | None = None

    @property
    def key_pitch(self) -> tuple[int, int] | None:
        """<summary>
        The measured key pitch as a pair, or None while it is unknown.
        </summary>
        <returns>(across, down) when both have been measured, else None.</returns>
        <remarks>
        One value on its own is no use, so a config with only one of the two
        answers None here rather than half a pitch. None does not stop a
        wallpaper being drawn: the keys are then treated as touching, which
        looks right on a picture without much detail and wrong on one with a
        line running through it.
        </remarks>"""
        if self.key_pitch_x is None or self.key_pitch_y is None:
            return None
        return self.key_pitch_x, self.key_pitch_y


@dataclass(frozen=True)
class WeatherSettings:
    """<summary>
    Where to fetch the weather for, and how often, for the weather tile.
    </summary>
    <remarks>
    Only used when a strip tile is of the weather kind; a config that has no
    weather tile still carries these and ignores them. The coordinates are a
    plain latitude and longitude, and the location name is a label for the
    tile rather than anything that is looked up.

    Refreshing costs a request to the weather service, so the floor of one
    minute is there to keep a mistyped value from hammering it.

    ``wind_units`` lets the wind be read in miles an hour beside a Celsius
    temperature, which is how Britain reads a forecast; None follows
    ``units``.
    </remarks>"""

    latitude: float = 51.5072
    longitude: float = -0.1276
    units: str = "metric"
    refresh_minutes: int = 10
    location_name: str = "London"
    wind_units: str | None = None

    @property
    def wind_unit_code(self) -> str:
        """<summary>The wind unit the forecast is asked for: "kmh" or "mph".</summary>
        <returns>``wind_units`` when set, else the one that goes with ``units``.</returns>"""
        return self.wind_units or ("mph" if self.units == "imperial" else "kmh")


LOOPBACK_ADDRESSES = ("127.0.0.1", "localhost", "::1")


@dataclass(frozen=True)
class KodiSettings:
    """<summary>
    Where Kodi's JSON RPC is, from [kodi], shared by every kodi key.
    </summary>
    <param name="url">The JSON RPC endpoint, normally ``/jsonrpc`` on port 8080
    of the machine running Kodi.</param>
    <param name="token_file">A file outside the config folder whose contents
    go in the Authorization header, as for a request action; Kodi wants
    ``Basic`` and the base64 of ``user:password``. None sends no header.</param>
    <param name="timeout_s">How long to wait for Kodi to answer.</param>
    <remarks>
    One table for the player rather than an address on every key, so a player
    that moves is edited once. The default points at this machine, which is
    where Kodi is when nothing says otherwise.
    </remarks>"""

    url: str = KODI_URL_DEFAULT
    token_file: str | None = None
    timeout_s: float = 5.0


@dataclass(frozen=True)
class TraySettings:
    """<summary>
    The daemon's icon in the system tray, from [tray].
    </summary>
    <param name="enabled">Whether the daemon puts an icon in the tray while it
    runs. On by default; a machine with no tray, or without the pystray
    package, simply logs that and runs without one.</param>
    <remarks>
    The icon is a way to reach the daemon with no terminal: open the
    configuration window or quit. It is a setting rather than a flag because
    the configuration page turns it on and off, and the daemon follows a
    reload, so there is nothing to restart.
    </remarks>"""

    enabled: bool = True


@dataclass(frozen=True)
class ServerSettings:
    """<summary>
    The local HTTP server that serves the configuration page.
    </summary>
    <remarks>
    Bound to the loopback address by default, which is the safe setting: the
    page can change what every key does and can launch a command, so anything
    that can reach it can run programs as this user.

    Binding anywhere else is allowed but demands a token, and that is checked
    at load rather than at startup so the refusal is reported with the rest of
    the config errors. The token is a shared secret and belongs in a config
    file kept out of version control, never in the repository.
    </remarks>"""

    enabled: bool = True
    bind: str = "127.0.0.1"
    port: int = 8765
    token: str | None = None


@dataclass(frozen=True)
class Config:
    """<summary>
    A whole validated config file: everything the daemon needs to run.
    </summary>
    <remarks>
    Existing at all is the guarantee. Nothing downstream revalidates, so
    anything that builds one of these by hand rather than through
    <see cref="parse"/> owes the same checks, and the tests that build one
    directly are the only place that is reasonable.

    ``base_dir`` is what relative image paths were resolved against and is
    kept so the document form can turn absolute paths back into relative
    ones. ``path`` is None for a config parsed from text rather than read
    from a file, which is the usual case in the tests and when the
    configuration page previews an edit before saving it.
    </remarks>"""

    deck: DeckSettings
    weather: WeatherSettings
    strip: tuple[StripTile, ...]
    pages: tuple[Page, ...]
    base_dir: Path
    path: Path | None = None
    server: ServerSettings = ServerSettings()
    strip_visible: tuple[int, int] = STRIP_VISIBLE_DEFAULT
    kodi: KodiSettings = KodiSettings()
    tray: TraySettings = TraySettings()

    def page_named(self, name: str) -> Page | None:
        """<summary>
        The page with this exact name, or None when there is no such page.
        </summary>
        <param name="name">A page name, matched exactly and case sensitively.</param>
        <returns>The page, or None.</returns>
        <remarks>
        None should not happen for a name that came out of a page action,
        since those are checked at load, so treat it as a bug rather than as
        a user error. It does happen for a name typed somewhere later, such
        as on the command line.
        </remarks>
        """
        for page in self.pages:
            if page.name == name:
                return page
        return None


def load(path: str | Path) -> Config:
    """<summary>
    Read a config file from disk and validate the whole of it.
    </summary>
    <param name="path">The config.toml to read.</param>
    <returns>A validated Config, with base_dir set to the file's folder.</returns>
    <remarks>
    Relative image paths end up resolved against the folder the file is in,
    not against the working directory, so the same config works whatever the
    daemon was started from. Does not create the file: call
    <see cref="ensure_config"/> first if it may not be there yet.
    </remarks>
    
    <exception cref="ConfigError">The file cannot be read, is not valid TOML,
    or says something that is not allowed.</exception>"""
    path = Path(path)
    try:
        # utf-8-sig: Notepad and PowerShell like to put a byte order mark at
        # the front of a file, and TOML would reject it as an invalid statement.
        text = path.read_text(encoding="utf-8-sig")
    except OSError as err:
        raise ConfigError(f"cannot read {path}: {err}") from err
    except UnicodeDecodeError as err:
        # Not an OSError. Notepad saving as ANSI or UTF-16 is the usual cause.
        raise ConfigError(f"{path} is not saved as UTF-8: {err}") from err
    return parse(text, path.parent, path)


def parse(text: str, base_dir: str | Path, path: Path | None = None) -> Config:
    """<summary>
    Validate config text and build the Config, without touching the disk.
    </summary>
    <param name="text">The whole file as text, byte order mark already gone.</param>
    <param name="base_dir">The folder relative image paths resolve against.</param>
    <param name="path">Where the text came from, or None when it came from
    the configuration page rather than from a file.</param>
    <returns>A validated Config.</returns>
    <remarks>
    This is where the promise that a Config is valid is actually kept, and it
    is the only way to make one that anything else should use. The
    configuration page parses an edit through here before saving it, so a bad
    edit is refused while the good file is still on disk.

    Errors are raised one at a time and parsing stops at the first, so a file
    with several faults takes several attempts to fix. That is deliberate:
    one clear message about one place beats a list to work through.

    The order the sections are parsed in matters only for pages, which are
    done last because the check that every page action names a real page
    needs every page name to be known first.
    </remarks>
    
    <exception cref="ConfigError">The text is not valid TOML, or says
    something that is not allowed.</exception>"""
    base_dir = Path(base_dir)
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as err:
        raise ConfigError(f"not valid TOML: {err}") from err

    deck = _parse_deck(_table(data, "deck", {}))
    weather = _parse_weather(_table(data, "weather", {}))
    strip_table = _table(data, "strip", {})
    strip = _parse_strip(strip_table, base_dir)
    visible = (_int(strip_table, "visible_width", "[strip]", STRIP_VISIBLE_DEFAULT[0], 8, 200),
               _int(strip_table, "visible_height", "[strip]", STRIP_VISIBLE_DEFAULT[1], 8, 200))
    pages = _parse_pages(data.get("pages"), base_dir)
    server = _parse_server(_table(data, "server", {}))
    kodi = _parse_kodi(_table(data, "kodi", {}))
    tray = _parse_tray(_table(data, "tray", {}))
    return Config(deck=deck, weather=weather, strip=strip, pages=pages, base_dir=base_dir,
                  path=path, server=server, strip_visible=visible, kodi=kodi, tray=tray)


# Parsing helpers. Every error names the place in the file it came from.


def _table(data: dict, key: str, default: Any) -> dict:
    """
    <summary>
    A sub table of a parsed config, or the default when the key is absent.
    </summary>
    <param name="data">The parsed document or an enclosing table.</param>
    <param name="key">Table name.</param>
    <param name="default">Returned when the key is missing.</param>
    <returns>A dict.</returns>
    <exception cref="ConfigError">When the key is present but is not a table.</exception>
    """
    value = data.get(key, default)
    if not isinstance(value, dict):
        raise ConfigError(f"[{key}] must be a table")
    return value


def _int(table: dict, key: str, where: str, default: int | None = None,
         low: int | None = None, high: int | None = None) -> int:
    """<summary>
    A whole number from a table, checked for type and range.
    </summary>
    <param name="table">The TOML table to read from.</param>
    <param name="key">The key inside it.</param>
    <param name="where">How to name this place in an error, such as "[deck]".</param>
    <param name="default">Used when the key is absent. None makes it required.</param>
    <param name="low">Lowest allowed value, or None for no floor.</param>
    <param name="high">Highest allowed value, or None for no ceiling.</param>
    <returns>The value, known to be an int inside the range.</returns>
    <remarks>
    A bool is rejected even though Python counts one as an int, because
    ``true`` in a TOML file means a mistake here and would otherwise be
    accepted as 1 and quietly do something.

    A default of None is the only way to say required, so there is no way to
    have an optional value that defaults to nothing. That is why the callers
    that want an absent value to stay absent test for the key themselves.
    </remarks>
    
    <exception cref="ConfigError">Absent and required, the wrong type, or out
    of range.</exception>"""
    value = table.get(key, default)
    if value is None:
        raise ConfigError(f"{where}: '{key}' is required")
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(f"{where}: '{key}' must be a whole number")
    if low is not None and value < low or high is not None and value > high:
        raise ConfigError(f"{where}: '{key}' must be between {low} and {high}")
    return value


def _float(table: dict, key: str, where: str, default: float) -> float:
    """<summary>
    A number from a table, accepting a whole number and widening it.
    </summary>
    <param name="table">The TOML table to read from.</param>
    <param name="key">The key inside it.</param>
    <param name="where">How to name this place in an error.</param>
    <param name="default">Used when the key is absent. Always has one, so
    nothing read through here can be required.</param>
    <returns>The value as a float.</returns>
    <remarks>
    An int is accepted and widened, because writing a latitude as ``51`` in
    the file is reasonable and TOML would hand it back as an int. A bool is
    rejected for the same reason as in <see cref="_int"/>. No range checking:
    the callers that need one do it themselves against their own limits.
    </remarks>
    
    <exception cref="ConfigError">The value is not a number.</exception>"""
    value = table.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{where}: '{key}' must be a number")
    return float(value)


def _str(table: dict, key: str, where: str, default: str | None = None, required: bool = False) -> str | None:
    """<summary>
    Text from a table, or None when it is absent and not required.
    </summary>
    <param name="table">The TOML table to read from.</param>
    <param name="key">The key inside it.</param>
    <param name="where">How to name this place in an error.</param>
    <param name="default">Used when the key is absent.</param>
    <param name="required">True to refuse an absent value rather than
    returning None.</param>
    <returns>The text as written, spacing included, or None.</returns>
    <remarks>
    Text that is present but only whitespace is refused rather than returned,
    since an empty name or an empty command is a mistake every time. That
    means None and "" are not interchangeable here: None is absent, and ""
    never comes back.

    The return type includes None even with ``required`` set, because the type
    checker cannot see the connection, which is why so many callers end with
    ``or`` and a fallback that can never be reached.
    </remarks>
    
    <exception cref="ConfigError">Absent and required, not text, or blank.</exception>"""
    value = table.get(key, default)
    if value is None:
        if required:
            raise ConfigError(f"{where}: '{key}' is required")
        return None
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{where}: '{key}' must be text")
    return value


def _parse_deck(table: dict) -> DeckSettings:
    """<summary>
    Build the deck wide settings from the [deck] table.
    </summary>
    <param name="table">The [deck] table, or an empty dict when it is absent.</param>
    <returns>Validated DeckSettings, every field defaulted where missing.</returns>
    <remarks>
    An absent [deck] table is legal and gives a working deck on defaults, so
    this must cope with an empty dict.

    The two key pitches are the exception to defaulting: they are read only
    when the key is actually present, because None means not yet measured and
    no number could stand in for that.
    </remarks>
    
    <exception cref="ConfigError">A value is of the wrong type, out of range,
    or not one of the allowed choices.</exception>"""
    official = _str(table, "official_software", "[deck]", "ask") or "ask"
    if official not in OFFICIAL_SOFTWARE_CHOICES:
        raise ConfigError(f"[deck]: 'official_software' must be one of {', '.join(OFFICIAL_SOFTWARE_CHOICES)}")
    flash = table.get("press_flash", True)
    if not isinstance(flash, bool):
        raise ConfigError("[deck]: 'press_flash' must be true or false")
    follow = table.get("follow_focus", False)
    if not isinstance(follow, bool):
        raise ConfigError("[deck]: 'follow_focus' must be true or false")
    return DeckSettings(
        brightness=_int(table, "brightness", "[deck]", 80, 0, 100),
        sleep_after_minutes=_int(table, "sleep_after_minutes", "[deck]", 0, 0, 24 * 60),
        official_software=official,
        press_flash=flash,
        background=_colour(table, "background", "[deck]", DEFAULT_BACKGROUND) or DEFAULT_BACKGROUND,
        long_press_ms=_int(table, "long_press_ms", "[deck]", LONG_PRESS_DEFAULT_MS, *LONG_PRESS_RANGE),
        double_press_ms=_int(table, "double_press_ms", "[deck]", DOUBLE_PRESS_DEFAULT_MS, *DOUBLE_PRESS_RANGE),
        follow_focus=follow,
        focus_poll_ms=_int(table, "focus_poll_ms", "[deck]", FOCUS_POLL_DEFAULT_MS, *FOCUS_POLL_RANGE),
        key_pitch_x=_int(table, "key_pitch_x", "[deck]", 0, *KEY_PITCH_RANGE) if "key_pitch_x" in table else None,
        key_pitch_y=_int(table, "key_pitch_y", "[deck]", 0, *KEY_PITCH_RANGE) if "key_pitch_y" in table else None,
        night_brightness=_int(table, "night_brightness", "[deck]", 0, 0, 100),
        theme=_theme(table, "[deck]"),
    )


def _theme(table: dict, where: str) -> str | None:
    """<summary>
    The ``theme`` field: the slug of a shipped theme that declares a look.
    </summary>
    <param name="table">The table to read from.</param>
    <param name="where">Which table, for the error.</param>
    <returns>The slug, or None when the field is absent or empty.</returns>
    <exception cref="ConfigError">Not a string, or no shipped theme of that
    name has a look to lend.</exception>
    <remarks>Checked against the installed themes now rather than at draw
    time, in keeping with everything else here: a theme that is not there
    would otherwise draw plain tiles with no word of why.</remarks>
    """
    value = _str(table, "theme", where)
    if not value:
        return None
    if themes.look(value) is None:
        raise ConfigError(f"{where}: 'theme' names no installed theme with a look: '{value}'")
    return value


def _colour(table: dict, key: str, where: str, default: str | None = None) -> str | None:
    """<summary>
    A '#rrggbb' colour, checked now so a typo is reported at load.
    </summary>
    <param name="table">The table to read from.</param>
    <param name="key">The key holding the colour.</param>
    <param name="where">How to name this place in an error.</param>
    <param name="default">Used when the key is absent, or None for no colour.</param>
    <returns>The colour normalised to lower case with a leading hash, or None.</returns>
    <remarks>
    The leading hash is optional in the file and always present in the
    answer, so everything downstream can assume one form. Checking here is
    what turns a mistyped colour into one error at load rather than a key
    that silently refuses to draw.

    The animations import is deliberately inside the function: config is
    imported by almost everything, and importing the drawing code at module
    scope would drag Pillow into tools that never draw anything.
    </remarks>
    
    <exception cref="ConfigError">The value is not text, or is not a colour
    the animations module can read.</exception>"""
    from . import animations

    value = _str(table, key, where, default)
    if value is None:
        return None
    try:
        animations.parse_colour(value)
    except ValueError as err:
        raise ConfigError(f"{where}: '{key}': {err}") from err
    return value.strip().lower() if value.startswith("#") else "#" + value.strip().lower()


def _parse_mark(raw: Any, where: str) -> MarkSettings:
    """<summary>
    The key's running border settings, defaulted when the table is absent.
    </summary>
    <param name="raw">The key's ``mark`` value, or None when there is none.</param>
    <param name="where">How to name this key in an error.</param>
    <returns>MarkSettings, all defaults when nothing was written.</returns>
    <remarks>
    Absent and all defaults are the same thing, on purpose, which is what
    lets <see cref="_mark_document"/> leave the table out again when writing
    the file back rather than filling it with values nobody typed.
    </remarks>
    
    <exception cref="ConfigError">``mark`` is not a table, or its style is not
    one of MARK_STYLES.</exception>"""
    if raw is None:
        return MarkSettings()
    if not isinstance(raw, dict):
        raise ConfigError(f"{where}: 'mark' must be a table")
    style = (_str(raw, "style", where, "auto") or "auto").strip().lower()
    if style not in MARK_STYLES:
        raise ConfigError(f"{where}: 'mark.style' must be one of {', '.join(MARK_STYLES)}")
    return MarkSettings(
        style=style,
        colour=_colour(raw, "colour", where),
        flash_ms=_int(raw, "flash_ms", where, MARK_DEFAULT_FLASH_MS,
                      MARK_FLASH_MIN_MS, MARK_FLASH_MAX_MS),
    )


def _mark_document(mark: MarkSettings | None) -> dict | None:
    """<summary>
    The document form, or None when it is all defaults so nothing is written.
    </summary>
    <param name="mark">The key's mark settings, or None.</param>
    <returns>A plain dict, or None to leave the table out of the file.</returns>
    <remarks>
    The None for an all defaults mark is what keeps a saved config as short
    as the one the user wrote. Without it, every key in the file would grow a
    mark table the moment the configuration page saved once, and the round
    trip test comparing a config with its rewritten self would still pass
    while the file quietly filled with noise.
    </remarks>
    """
    if mark is None or mark == MarkSettings():
        return None
    return {"style": mark.style, "colour": mark.colour, "flash_ms": mark.flash_ms}


def _parse_animation(table: Any, where: str) -> AnimationConfig:
    """<summary>
    Build an animation from either a table or a bare kind name.
    </summary>
    <param name="table">An animation table, or just the kind as a string.</param>
    <param name="where">How to name this place in an error.</param>
    <returns>A validated AnimationConfig with the frame rate already smoothed.</returns>
    <remarks>
    A plain string is accepted as shorthand for a table with only a kind,
    because most animations want nothing but their name.

    The frame rate that comes back is not the one asked for. It goes through
    the animations module's smoothing first, which picks a rate that divides
    evenly into the loop, so a config asking for something awkward gets the
    nearest workable rate rather than a stuttering key.
    </remarks>
    
    <exception cref="ConfigError">Not a table or a name, an unknown kind, a
    bad colour, or a speed or frame rate out of range.</exception>"""
    from . import animations

    if isinstance(table, str):
        table = {"kind": table}
    if not isinstance(table, dict):
        raise ConfigError(f"{where}: 'animation' must be a table or a kind name")
    kind = _str(table, "kind", where, required=True) or ""
    if kind not in animations.KINDS:
        raise ConfigError(f"{where}: unknown animation '{kind}', expected one of {', '.join(animations.KINDS)}")
    colour = _str(table, "colour", where, animations.DEFAULT_COLOUR) or animations.DEFAULT_COLOUR
    try:
        animations.parse_colour(colour)
    except ValueError as err:
        raise ConfigError(f"{where}: {err}") from err
    speed = _float(table, "speed", where, 1.0)
    if not 0.25 <= speed <= 4:
        raise ConfigError(f"{where}: 'speed' must be between 0.25 and 4")
    fps = _int(table, "fps", where, animations.DEFAULT_FPS, 1, animations.MAX_FPS)
    return AnimationConfig(kind=kind, colour=colour, speed=speed, fps=animations.smooth_fps(fps))


def _parse_server(table: dict) -> ServerSettings:
    """<summary>
    Build the configuration page server settings from the [server] table.
    </summary>
    <param name="table">The [server] table, or an empty dict when absent.</param>
    <returns>Validated ServerSettings.</returns>
    <remarks>
    The refusal to bind off the local machine without a token is the one
    check here that is about safety rather than about types, and it is done
    at load so the daemon cannot come up listening to the network on a config
    that merely forgot the token. Do not relax it to a warning.

    Port 0 is allowed and means let the operating system choose, which is how
    the tests start a server without picking a port that might be taken.
    </remarks>
    
    <exception cref="ConfigError">A value is of the wrong type, the port is
    out of range, or a non local bind address was given with no token.</exception>"""
    enabled = table.get("enabled", True)
    if not isinstance(enabled, bool):
        raise ConfigError("[server]: 'enabled' must be true or false")
    bind = _str(table, "bind", "[server]", "127.0.0.1") or "127.0.0.1"
    token = _str(table, "token", "[server]")
    if bind not in LOOPBACK_ADDRESSES and not token:
        raise ConfigError("[server]: a 'token' is required when 'bind' is not the local machine")
    return ServerSettings(
        enabled=enabled, bind=bind,
        port=_int(table, "port", "[server]", 8765, 0, 65535),
        token=token,
    )


def _parse_kodi(table: dict) -> KodiSettings:
    """<summary>
    Build the Kodi settings from the [kodi] table.
    </summary>
    <param name="table">The [kodi] table, or an empty dict when absent.</param>
    <returns>Validated KodiSettings.</returns>
    <remarks>Parsed whether or not any key talks to Kodi, so an absent table
    must give working defaults.</remarks>
    <exception cref="ConfigError">A value is of the wrong type or the
    timeout is out of range.</exception>"""
    url = _str(table, "url", "[kodi]", KODI_URL_DEFAULT) or KODI_URL_DEFAULT
    if not url.startswith(("http://", "https://")):
        raise ConfigError("[kodi]: 'url' must start with http:// or https://")
    return KodiSettings(
        url=url,
        token_file=_str(table, "token_file", "[kodi]") or None,
        timeout_s=_float(table, "timeout_s", "[kodi]", 5.0),
    )


def _parse_tray(table: dict) -> TraySettings:
    """<summary>
    Build the tray icon settings from the [tray] table.
    </summary>
    <param name="table">The [tray] table, or an empty dict when absent.</param>
    <returns>Validated TraySettings.</returns>
    <remarks>An absent table means the icon is wanted: the setting exists so
    it can be turned off, not so it has to be turned on.</remarks>
    <exception cref="ConfigError">'enabled' is not true or false.</exception>"""
    enabled = table.get("enabled", True)
    if not isinstance(enabled, bool):
        raise ConfigError("[tray]: 'enabled' must be true or false")
    return TraySettings(enabled=enabled)


def _parse_weather(table: dict) -> WeatherSettings:
    """<summary>
    Build the weather tile settings from the [weather] table.
    </summary>
    <param name="table">The [weather] table, or an empty dict when absent.</param>
    <returns>Validated WeatherSettings.</returns>
    <remarks>
    Parsed whether or not the config has a weather tile, so an absent table
    must give working defaults rather than an error. The coordinates are not
    range checked: an impossible one gets no weather back from the service
    and shows as an empty tile, which is a clearer answer than refusing to
    load the whole config over a tile nobody may be using.
    </remarks>
    
    <exception cref="ConfigError">A value is of the wrong type, or the units
    are neither metric nor imperial.</exception>"""
    units = _str(table, "units", "[weather]", "metric")
    if units not in ("metric", "imperial"):
        raise ConfigError("[weather]: 'units' must be 'metric' or 'imperial'")
    wind_units = _str(table, "wind_units", "[weather]")
    if wind_units is not None and wind_units not in WIND_UNITS:
        raise ConfigError(f"[weather]: 'wind_units' must be one of {', '.join(WIND_UNITS)}")
    return WeatherSettings(
        latitude=_float(table, "latitude", "[weather]", 51.5072),
        longitude=_float(table, "longitude", "[weather]", -0.1276),
        units=units,
        wind_units=wind_units,
        refresh_minutes=_int(table, "refresh_minutes", "[weather]", 10, 1, 24 * 60),
        location_name=_str(table, "location_name", "[weather]", "London") or "London",
    )


def _parse_strip(table: dict, base_dir: Path) -> tuple[StripTile, ...]:
    """<summary>
    Build the three strip tiles from the [strip] table.
    </summary>
    <param name="table">The [strip] table, or an empty dict when absent.</param>
    <param name="base_dir">The folder relative image paths resolve against.</param>
    <returns>Exactly STRIP_ROWS tiles, in top to bottom order.</returns>
    <remarks>
    Exactly three, never fewer: the strip has three panels and a short list is
    refused rather than padded, because a config that means to leave one empty
    should say "blank" and be readable as meaning it.

    A bare string is a kind if it is one of STRIP_TILE_KINDS and an image path
    otherwise, which is the trap here. A kind name misspelt is not an error:
    it becomes an image path that does not exist, and shows up as a tile with
    the missing marker rather than as a message at load.
    </remarks>
    
    <exception cref="ConfigError">The list is not exactly three entries, or an
    entry is neither a known kind, an image path, nor a table this
    understands.</exception>"""
    raw = table.get("tiles", ["clock", "date", "weather"])
    if not isinstance(raw, list) or len(raw) != STRIP_ROWS:
        raise ConfigError(f"[strip]: 'tiles' must be a list of exactly {STRIP_ROWS} entries")
    tiles = []
    for index, entry in enumerate(raw):
        where = f"[strip] tiles[{index}]"
        if isinstance(entry, str):
            if entry in STRIP_TILE_KINDS:
                tiles.append(StripTile(kind=entry))
            else:
                tiles.append(StripTile(kind="image", image=_resolve(entry, base_dir)))
        elif isinstance(entry, dict) and isinstance(entry.get("image"), str):
            fit = entry.get("fit", False)
            if not isinstance(fit, bool):
                raise ConfigError(f"{where}: 'fit' must be true or false")
            tiles.append(StripTile(kind="image", image=_resolve(entry["image"], base_dir), fit=fit,
                                   background=_colour(entry, "background", where)))
        elif isinstance(entry, dict) and entry.get("animation") is not None:
            tiles.append(StripTile(kind="animation", animation=_parse_animation(entry["animation"], where),
                                   background=_colour(entry, "background", where)))
        elif isinstance(entry, dict) and entry.get("image") is None and isinstance(entry.get("kind"), str):
            kind = entry["kind"]
            if kind not in STRIP_TILE_KINDS:
                raise ConfigError(f"{where}: unknown kind '{kind}'")
            source = _str(entry, "source", where, "local") or "local"
            if source not in PLAYING_SOURCES:
                raise ConfigError(f"{where}: 'source' must be one of {', '.join(PLAYING_SOURCES)}")
            if source != "local" and kind != "playing":
                raise ConfigError(f"{where}: only a playing tile takes a 'source'")
            art = entry.get("art", True)
            if not isinstance(art, bool):
                raise ConfigError(f"{where}: 'art' must be true or false")
            if not art and kind != "playing":
                raise ConfigError(f"{where}: only a playing tile takes 'art'")
            url = token_file = None
            if source == "kodi":
                url = _str(entry, "url", where, required=True) or ""
                if not url.startswith(("http://", "https://")):
                    raise ConfigError(f"{where}: 'url' must start with http:// or https://")
                token_file = _str(entry, "token_file", where) or None
            tiles.append(StripTile(kind=kind, background=_colour(entry, "background", where),
                                   source=source, url=url, token_file=token_file, art=art))
        else:
            raise ConfigError(f"{where}: must be one of {', '.join(STRIP_TILE_KINDS)} or an image path")
    return tuple(tiles)


def _parse_pages(raw: Any, base_dir: Path) -> tuple[Page, ...]:
    """<summary>
    Build every page, then check that page actions point at pages that exist.
    </summary>
    <param name="raw">The [[pages]] list from the file.</param>
    <param name="base_dir">The folder relative image paths resolve against.</param>
    <returns>The pages in file order. The first is the one shown at startup.</returns>
    <remarks>
    Two passes, and they cannot be merged. The first builds the pages and
    collects the names; only then can the second check that every page action
    has somewhere to go, because a page is allowed to jump forwards to one
    defined later in the file.

    The check reaches into multi actions as well, so a page jump buried in a
    step is caught like any other. The words in PAGE_TARGETS are allowed
    anywhere a page name is, and mean next and previous rather than a page
    somebody forgot to define.

    Order is kept, which matters: the first page is what the deck shows when
    it starts, and next and previous walk the list as written.
    </remarks>
    
    <exception cref="ConfigError">There are no pages, a page is not a table, a
    name is used twice, or a page action names a page that does not exist.</exception>"""
    if not isinstance(raw, list) or not raw:
        raise ConfigError("at least one [[pages]] entry is required")
    pages: list[Page] = []
    names: set[str] = set()
    for index, table in enumerate(raw):
        where = f"[[pages]] #{index + 1}"
        if not isinstance(table, dict):
            raise ConfigError(f"{where}: must be a table")
        name = _str(table, "name", where, required=True) or ""
        if name in names:
            raise ConfigError(f"{where}: page name '{name}' is used twice")
        names.add(name)
        wallpaper = _str(table, "wallpaper", where)
        pages.append(Page(name=name, keys=_parse_keys(table.get("keys", []), f"page '{name}'", base_dir),
                          match_window=_pattern(table, "match_window", where),
                          wallpaper=_resolve(wallpaper, base_dir) if wallpaper else None,
                          changed=_changed(table, where), theme=_theme(table, where)))

    for page in pages:
        for key in page.keys.values():
            where = f"page '{page.name}' key {key.row},{key.column}"
            for action in (key.action, key.action_long, key.action_double):
                _check_page_targets(action, names, where)
            _check_lamp_page(key.lamp, names, where)
    return tuple(pages)


def _check_lamp_page(lamp: LampSettings | None, names: set[str], where: str) -> None:
    """<summary>A page lamp must name a page that exists.</summary>
    <param name="lamp">The key's lamp, or None.</param>
    <param name="names">Every page name in the file.</param>
    <param name="where">How to name the key in an error.</param>
    <exception cref="ConfigError">The lamp sums a page that is not there.</exception>"""
    if lamp is not None and lamp.kind == "page" and lamp.page not in names:
        raise ConfigError(f"{where} lamp: page '{lamp.page}' does not exist")


def _changed(table: dict, where: str) -> str | None:
    """<summary>
    A page's ``changed`` stamp, checked to be a date and time.
    </summary>
    <param name="table">The page's table.</param>
    <param name="where">Where in the file, for the error.</param>
    <returns>The stamp exactly as written, or None when the page has none.</returns>
    <remarks>
    Kept as the text it was written as rather than parsed into a datetime,
    because the page compares stamps as text and writes them back as text,
    and a round trip through a datetime would change the form of a stamp
    that was written with a different offset. Only the check that it is a
    date and time at all is done here, so a mangled value is reported at
    load instead of breaking the sort on the page.
    </remarks>
    <exception cref="ConfigError">The value is not text or is not an ISO 8601
    date and time.</exception>"""
    value = _str(table, "changed", where)
    if not value:
        return None
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as err:
        raise ConfigError(f"{where}: 'changed' must be an ISO 8601 date and time, not {value!r}") from err
    return value


def _pattern(table: dict, key: str, where: str) -> str | None:
    """<summary>
    A regular expression, compiled now so a typo is reported at load.
    </summary>
    <param name="table">The table to read from.</param>
    <param name="key">The key holding the expression.</param>
    <param name="where">How to name this place in an error.</param>
    <returns>The expression as written, or None when the key is absent.</returns>
    <remarks>
    The compiled object is thrown away and the text is what is kept, because
    the caller that matches windows compiles it again with its own flags.
    Compiling here is purely the check, and it uses the same case insensitive
    flag the matcher does so that a pattern which compiles at load cannot
    fail later.
    </remarks>
    
    <exception cref="ConfigError">The value is not text, or will not
    compile.</exception>"""
    value = _str(table, key, where)
    if value is None:
        return None
    try:
        re.compile(value, re.IGNORECASE)
    except re.error as err:
        raise ConfigError(f"{where}: '{key}' is not a valid regular expression: {err}") from err
    return value


def _parse_keys(raw: Any, where: str, base_dir: Path) -> dict[tuple[int, int], KeyConfig]:
    """<summary>
    Build one page's keys, keyed by their (row, column) position.
    </summary>
    <param name="raw">The page's ``keys`` list, possibly absent.</param>
    <param name="where">How to name this page in an error.</param>
    <param name="base_dir">The folder relative image paths resolve against.</param>
    <returns>A sparse dict: only positions that were written appear.</returns>
    <remarks>
    Only the fifteen LCD keys can be configured here, so the column is held
    below KEY_COLUMNS and the strip column is out of reach. A strip tile is
    configured in [strip] instead, and an action on one would never fire
    anyway.

    The same position twice is refused rather than the later one winning,
    because silently dropping a key somebody wrote is worse than making them
    choose which one they meant.

    A page with no keys at all is allowed and draws as an empty grid. That is
    what a page looks like the moment the configuration page creates it.
    </remarks>
    
    <exception cref="ConfigError">An entry is not a table, a position is off
    the key grid or used twice, or one of its values is bad.</exception>"""
    if not isinstance(raw, list):
        raise ConfigError(f"{where}: 'keys' must be a list of tables")
    keys: dict[tuple[int, int], KeyConfig] = {}
    for index, table in enumerate(raw):
        here = f"{where} keys[{index}]"
        if not isinstance(table, dict):
            raise ConfigError(f"{here}: must be a table")
        row = _int(table, "row", here, None, 0, ROWS - 1)
        column = _int(table, "column", here, None, 0, KEY_COLUMNS - 1)
        if (row, column) in keys:
            raise ConfigError(f"{here}: row {row} column {column} is assigned twice")
        image = _str(table, "image", here)
        image_active = _str(table, "image_active", here)
        animation = table.get("animation")

        def action_for(field: str, label: str):
            """
            <summary>
            Parse the action stored under a field of the current table, or None when it is absent.
            </summary>
            <param name="field">Key in the table.</param>
            <param name="label">Name for the error message.</param>
            <returns>A parsed action or None.</returns>
            """
            raw = table.get(field)
            return _parse_action(raw, f"{here} {label}") if raw is not None else None

        actions = (action_for("action", "action"), action_for("action_long", "long press action"),
                   action_for("action_double", "double press action"))
        own_player = any(a is not None and a.type == "kodi" for a in actions)
        keys[(row, column)] = KeyConfig(
            row=row, column=column,
            image=_resolve(image, base_dir) if image else None,
            label=_str(table, "label", here),
            action=actions[0],
            animation=_parse_animation(animation, here) if animation is not None else None,
            background=_colour(table, "background", here),
            mark=_parse_mark(table.get("mark"), here),
            action_long=actions[1],
            action_double=actions[2],
            image_active=_resolve(image_active, base_dir) if image_active else None,
            label_active=_str(table, "label_active", here),
            lamp=_parse_lamp(table.get("lamp"), here, _page_target(actions)),
            playing=_parse_playing(table.get("playing"), here, own_player),
        )
    return keys


def _parse_playing(table: Any, where: str, own_player: bool = False) -> PlayingSource | None:
    """<summary>
    Build the player a key follows from its ``playing`` table, or None.
    </summary>
    <param name="table">The table from the file, or None.</param>
    <param name="where">How to name the key in an error.</param>
    <param name="own_player">True when the key has a kodi action, so a
    Kodi source may leave the address out and mean that action's player.</param>
    <returns>The source, or None.</returns>
    <remarks>The same checks as a playing strip panel's source, so the two
    refuse the same mistakes in the same words, plus the label.</remarks>
    <exception cref="ConfigError">Not a table, an unknown source or label,
    a Kodi source with an address that is not http or https, or one with
    no address on a key that has no kodi action to borrow it from.</exception>"""
    if table is None:
        return None
    here = f"{where} playing"
    if not isinstance(table, dict):
        raise ConfigError(f"{here}: must be a table")
    source = _str(table, "source", here, "local") or "local"
    if source not in PLAYING_SOURCES:
        raise ConfigError(f"{here}: 'source' must be one of {', '.join(PLAYING_SOURCES)}")
    label = _str(table, "label", here, "none") or "none"
    if label not in PLAYING_LABELS:
        raise ConfigError(f"{here}: 'label' must be one of {', '.join(PLAYING_LABELS)}")
    url = token_file = None
    if source == "kodi":
        url = _str(table, "url", here) or None
        if url is None and not own_player:
            raise ConfigError(f"{here}: needs a 'url', or a kodi action on the key to take the player from")
        if url is not None and not url.startswith(("http://", "https://")):
            raise ConfigError(f"{here}: 'url' must start with http:// or https://")
        token_file = _str(table, "token_file", here) or None
    return PlayingSource(source=source, url=url, token_file=token_file, label=label)


def _page_target(actions) -> str | None:
    """<summary>The page the first page action among a key's gestures leads to, by name, or None.</summary>
    <param name="actions">The plain, long and double actions, any of them None.</param>
    <returns>A page name, or None when no gesture goes to a named page;
    ``next`` and ``previous`` are not names and give None too.</returns>"""
    for action in actions:
        if action is not None and action.type == "page":
            target = action.params.get("page")
            if target and target not in ("next", "previous"):
                return target
            return None
    return None


def _parse_lamp(table: Any, where: str, page_target: str | None = None) -> LampSettings | None:
    """<summary>
    Build a key's lamp from its ``lamp`` table, or None when it has none.
    </summary>
    <param name="table">The table from the file, or None.</param>
    <param name="where">How to name the key in an error.</param>
    <param name="page_target">The page the key's own page action leads to,
    if any: what a page lamp watches when the file names no page.</param>
    <returns>The settings, or None.</returns>
    <remarks>The same checks as a status action's fields, so a lamp and a
    status key refuse the same mistakes in the same words. A wled lamp is
    asked on the wled key's default interval, a web one on the status
    key's, unless ``every_ms`` says otherwise. A page lamp has no address
    and no interval: it reads the other keys' lamps, which are polled on
    their own terms. Whether its page exists is checked once every page
    has been read, by <see cref="_check_lamp_page"/>.</remarks>
    <exception cref="ConfigError">Not a table, no address, an address that is
    not http or https (or, for a web lamp, tcp with a host and a port), an unknown kind, a page lamp with no page to watch,
    or a field of the wrong type.</exception>"""
    if table is None:
        return None
    here = f"{where} lamp"
    if not isinstance(table, dict):
        raise ConfigError(f"{here}: must be a table")
    kind = _str(table, "kind", here, "web") or "web"
    if kind not in LAMP_KINDS:
        raise ConfigError(f"{here}: 'kind' must be one of {', '.join(LAMP_KINDS)}")
    if kind == "page":
        page = _str(table, "page", here) or page_target
        if not page:
            raise ConfigError(f"{here}: a page lamp needs 'page', the name of the page whose lamps it sums, "
                              "unless the key's own action leads to a named page")
        raw = table.get("keys", [])
        if not isinstance(raw, list):
            raise ConfigError(f"{here}: 'keys' must be a list of [row, column] pairs")
        keys = []
        for entry in raw:
            if not (isinstance(entry, list) and len(entry) == 2 and all(isinstance(v, int) and not isinstance(v, bool) for v in entry)):
                raise ConfigError(f"{here}: 'keys' must be a list of [row, column] pairs")
            keys.append((entry[0], entry[1]))
        return LampSettings(kind="page", page=page, keys=tuple(keys))
    url = _str(table, "url", here, required=True) or ""
    if kind == "web" and url.startswith("tcp://"):
        _check_tcp_address(url, here)
    elif not url.startswith(("http://", "https://")):
        raise ConfigError(f"{here}: 'url' must start with http:// or https://"
                          + (", or be tcp://host:port" if kind == "web" else ""))
    insecure = table.get("insecure", False)
    if not isinstance(insecure, bool):
        raise ConfigError(f"{here}: 'insecure' must be true or false")
    expect = table.get("expect", "")
    if not isinstance(expect, str):
        raise ConfigError(f"{here}: 'expect' must be text")
    from . import lights as lights_module
    default_every = lights_module.DEFAULT_EVERY_MS if kind == "wled" else STATUS_EVERY_RANGE[0] * 12
    return LampSettings(
        url=url,
        every_ms=_int(table, "every_ms", here, default_every, *STATUS_EVERY_RANGE),
        insecure=insecure,
        expect=expect,
        token_file=_str(table, "token_file", here) or None,
        kind=kind,
    )


def _check_tcp_address(url: str, here: str) -> None:
    """<summary>
    Check a lamp's ``tcp://host:port`` address names a host and a port and nothing else.
    </summary>
    <param name="url">The address as written.</param>
    <param name="here">How to name the lamp in an error.</param>
    <remarks>A path or a query would mean nothing to a bare connection, so
    one is refused rather than ignored, the same way a stray field is.</remarks>
    <exception cref="ConfigError">No host, no port, a port out of range, or
    anything after the port.</exception>"""
    from urllib.parse import urlsplit
    message = f"{here}: a tcp address must be tcp://host:port, such as tcp://desktop:3389"
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise ConfigError(message) from None
    if not parts.hostname or port is None or not 0 < port < 65536 or parts.path not in ("", "/") \
            or parts.query or parts.fragment or parts.username or parts.password:
        raise ConfigError(message)


def _parse_action(table: Any, where: str, nested: bool = False) -> Action:
    """<summary>
    Validate one action table and turn it into an Action with its parameters.
    </summary>
    <param name="table">The action table from the file.</param>
    <param name="where">How to name this action in an error.</param>
    <param name="nested">True when this is a step of a multi action, which
    bars the types that toggle on and off.</param>
    <returns>An Action whose params are known good for its type.</returns>
    <remarks>
    This is the single place an action's parameters are checked, and
    everything downstream reads ``params`` by name without checking again. A
    new action type that is added to ACTION_TYPES and not given a branch here
    parses into an Action with no parameters at all and then fails on the
    press, which is exactly the failure this module exists to prevent.

    ``nested`` bars hold, boost, repeat and multi as steps. The first three
    are toggles: they run until the key is pressed again, and a step that
    never finishes would strand the rest of the sequence behind it. A multi
    inside a multi is barred to keep the nesting one deep. The positional
    types, toggle, timer, stopwatch and counter, are barred as steps too,
    since a step has no key of its own to act on. The same rule covers a
    toggle's on and off and a timer's done, which are parsed as nested.

    An empty key list is allowed for the key sending types on purpose. The
    configuration page saves a key as soon as its type is chosen, before
    anything has been captured, and an action with nothing to send simply
    does nothing rather than refusing to load.
    </remarks>
    
    <exception cref="ConfigError">Not a table, an unknown type, a missing or
    bad parameter, or a type that cannot be nested appearing as a step.</exception>"""
    if not isinstance(table, dict):
        raise ConfigError(f"{where}: 'action' must be a table")
    kind = _str(table, "type", where, required=True) or ""
    if kind not in ACTION_TYPES:
        raise ConfigError(f"{where}: unknown action type '{kind}', expected one of {', '.join(ACTION_TYPES)}")
    params: dict[str, Any] = {}
    # An empty key list is allowed for the key actions: the page saves a key
    # the moment its type is chosen, before anything has been captured, and
    # an action with nothing to send simply does nothing.
    if kind == "hotkey":
        params["keys"] = _combo(_optional_keys(table, where), where)
        # Zero holds nothing: the key is tapped, which is the old behaviour.
        params["hold_ms"] = _int(table, "hold_ms", where, 0, 0, HOTKEY_MAX_HOLD_MS)
    elif kind == "sequence":
        raw = table.get("keys", [])
        if isinstance(raw, str):
            raw = raw.split()
        if not isinstance(raw, list) or not all(isinstance(k, str) and k.strip() for k in raw):
            raise ConfigError(f"{where}: sequence action needs 'keys', a list of key combinations")
        params["keys"] = tuple(_combo(k, where) for k in raw)
        params["delay_ms"] = _int(table, "delay_ms", where, SEQUENCE_DEFAULT_DELAY_MS, 0, SEQUENCE_MAX_DELAY_MS)
    elif kind == "chord":
        hold = table.get("hold", "")
        if not isinstance(hold, str):
            raise ConfigError(f"{where}: 'hold' must be text")
        params["hold"] = _combo(hold, where)
        raw = table.get("keys", [])
        if isinstance(raw, str):
            raw = raw.split()
        if not isinstance(raw, list) or not all(isinstance(k, str) and k.strip() for k in raw):
            raise ConfigError(f"{where}: chord action needs 'keys', a list of key combinations")
        params["keys"] = tuple(_combo(k, where) for k in raw)
        for name, default in CHORD_DEFAULTS.items():
            params[name] = _int(table, name, where, default, 0, SEQUENCE_MAX_DELAY_MS)
        if params["delay_min_ms"] > params["delay_max_ms"]:
            raise ConfigError(f"{where}: delay_min_ms must not exceed delay_max_ms")
    elif kind == "hold":
        if nested:
            raise ConfigError(f"{where}: a hold action cannot be a step of a multi action")
        params["keys"] = _combo(_optional_keys(table, where), where)
        for name, default in HOLD_DEFAULTS.items():
            params[name] = _int(table, name, where, default, 0, HOLD_MAX_MS)
        if params["hold_min_ms"] > params["hold_max_ms"]:
            raise ConfigError(f"{where}: hold_min_ms must not exceed hold_max_ms")
        if params["release_min_ms"] > params["release_max_ms"]:
            raise ConfigError(f"{where}: release_min_ms must not exceed release_max_ms")
        if params["hold_max_ms"] == 0:
            raise ConfigError(f"{where}: hold_max_ms must be above zero")
    elif kind == "boost":
        # One key held down the whole time (forward), while a second is pressed
        # for on_ms and let go for off_ms, over and over, until it is switched
        # off by pressing the deck key again.
        if nested:
            raise ConfigError(f"{where}: a boost action cannot be a step of a multi action")
        hold = table.get("hold", "")
        if not isinstance(hold, str):
            raise ConfigError(f"{where}: 'hold' must be text")
        params["hold"] = _combo(hold, where)
        params["keys"] = _combo(_optional_keys(table, where), where)
        for name, default in BOOST_DEFAULTS.items():
            params[name] = _int(table, name, where, default, 0, HOLD_MAX_MS)
        if params["on_ms"] == 0:
            raise ConfigError(f"{where}: on_ms must be above zero")
        # The upper bounds default to the lower ones: a fixed rhythm unless asked.
        params["start_ms"] = _int(table, "start_ms", where, BOOST_START_DEFAULT_MS, 0, HOLD_MAX_MS)
        between = table.get("between", "")
        if not isinstance(between, str):
            raise ConfigError(f"{where}: 'between' must be text")
        params["between"] = _combo(between, where)
        params["between_after_ms"] = _int(table, "between_after_ms", where, BOOST_BETWEEN_AFTER_DEFAULT_MS, 0, HOLD_MAX_MS)
        for phase in ("on", "off", "start", "between_after"):
            params[f"{phase}_max_ms"] = _int(table, f"{phase}_max_ms", where, params[f"{phase}_ms"], 0, HOLD_MAX_MS)
            if params[f"{phase}_max_ms"] < params[f"{phase}_ms"]:
                raise ConfigError(f"{where}: {phase}_max_ms must not be below {phase}_ms")
    elif kind == "repeat":
        # Tap a key, wait every_ms, tap it again, until it is switched off.
        if nested:
            raise ConfigError(f"{where}: a repeat action cannot be a step of a multi action")
        params["keys"] = _combo(_optional_keys(table, where), where)
        params["every_ms"] = _int(table, "every_ms", where, REPEAT_DEFAULT_EVERY_MS, 0, HOLD_MAX_MS)
        if params["every_ms"] == 0:
            raise ConfigError(f"{where}: every_ms must be above zero")
    elif kind == "text":
        # Empty text is allowed for the same reason an empty key list is: the
        # page saves the key before anything has been typed into it.
        text = table.get("text", "")
        if not isinstance(text, str):
            raise ConfigError(f"{where}: 'text' must be text")
        params["text"] = text
        enter = table.get("enter", False)
        if not isinstance(enter, bool):
            raise ConfigError(f"{where}: 'enter' must be true or false")
        params["enter"] = enter
        params["delay_ms"] = _int(table, "delay_ms", where, 0, 0, TEXT_MAX_DELAY_MS)
    elif kind == "launch":
        # Empty is allowed for the same reason as an empty key list: the page
        # saves the key as soon as "Launch a program" is chosen, before a
        # command has been typed, and the runner does nothing for an empty one.
        command = table.get("command", "")
        if not isinstance(command, str):
            raise ConfigError(f"{where}: 'command' must be text")
        params["command"] = command.strip()
        for override in ("command_windows", "command_linux"):
            value = _str(table, override, where)
            if value:
                params[override] = value
    elif kind == "url":
        params["url"] = _str(table, "url", where, required=True)
    elif kind == "request":
        params["url"] = _str(table, "url", where, required=True)
        method = (_str(table, "method", where, "GET") or "GET").upper()
        if method not in REQUEST_METHODS:
            raise ConfigError(f"{where}: 'method' must be one of {', '.join(REQUEST_METHODS)}")
        params["method"] = method
        body = table.get("body")
        if body is not None:
            if not isinstance(body, str):
                raise ConfigError(f"{where}: 'body' must be text")
            params["body"] = body
        headers = table.get("headers", {})
        if not isinstance(headers, dict) or not all(
                isinstance(k, str) and k.strip() and isinstance(v, str) for k, v in headers.items()):
            raise ConfigError(f"{where}: 'headers' must be a table of text values")
        if headers:
            params["headers"] = dict(headers)
        token_file = _str(table, "token_file", where)
        if token_file:
            # The token stays in its own file and the config only names it,
            # so a saved config or a copied config folder never carries it.
            # Absolute so it cannot quietly point inside the config folder.
            if not os.path.isabs(os.path.expanduser(token_file)):
                raise ConfigError(f"{where}: 'token_file' must be an absolute path (a ~ is allowed)")
            params["token_file"] = token_file
        params["timeout_s"] = _int(table, "timeout_s", where, REQUEST_DEFAULT_TIMEOUT_S, *REQUEST_TIMEOUT_RANGE)
    elif kind == "page":
        params["page"] = _str(table, "page", where, required=True)
    elif kind == "brightness":
        if "value" in table:
            params["value"] = _int(table, "value", where, None, 0, 100)
        elif "delta" in table:
            params["delta"] = _int(table, "delta", where, None, -100, 100)
        else:
            raise ConfigError(f"{where}: brightness action needs 'value' or 'delta'")
    elif kind == "multi":
        if nested:
            raise ConfigError(f"{where}: a multi action cannot contain another multi action")
        steps = table.get("steps")
        if not isinstance(steps, list) or not steps:
            raise ConfigError(f"{where}: multi action needs a non empty 'steps' list")
        params["steps"] = tuple(_parse_action(step, f"{where} steps[{i}]", nested=True)
                                for i, step in enumerate(steps))
        params["delay_ms"] = _int(table, "delay_ms", where, 0, 0, 60_000)
    elif kind in POSITIONAL_ACTIONS:
        if nested:
            raise ConfigError(f"{where}: a {kind} action cannot be a step of another action")
        if kind == "toggle":
            # Either half may be empty while the page is filling the key in;
            # a toggle with neither still flips its face, which is a use.
            for half in ("on", "off"):
                raw = table.get(half)
                if raw is not None:
                    params[half] = _parse_action(raw, f"{where} {half}", nested=True)
        elif kind == "timer":
            reset = table.get("reset", False)
            if not isinstance(reset, bool):
                raise ConfigError(f"{where}: 'reset' must be true or false")
            if reset:
                params["reset"] = True
            elif "seconds" in table:
                params["seconds"] = _int(table, "seconds", where, None, *TIMER_RANGE)
            else:
                raise ConfigError(f"{where}: timer action needs 'seconds' (or reset = true)")
            raw = table.get("done")
            if raw is not None:
                params["done"] = _parse_action(raw, f"{where} done", nested=True)
        elif kind == "stopwatch":
            reset = table.get("reset", False)
            if not isinstance(reset, bool):
                raise ConfigError(f"{where}: 'reset' must be true or false")
            if reset:
                params["reset"] = True
        elif kind == "counter":
            reset = table.get("reset", False)
            if not isinstance(reset, bool):
                raise ConfigError(f"{where}: 'reset' must be true or false")
            if reset:
                params["reset"] = True
            else:
                params["step"] = _int(table, "step", where, 1, *COUNTER_STEP_RANGE)
    elif kind == "volume":
        given = [name for name in ("value", "delta", "mute") if name in table]
        if len(given) != 1:
            raise ConfigError(f"{where}: volume action needs exactly one of 'value', 'delta' or 'mute'")
        if given[0] == "value":
            params["value"] = _int(table, "value", where, None, *VOLUME_RANGE)
        elif given[0] == "delta":
            params["delta"] = _int(table, "delta", where, None, *VOLUME_DELTA_RANGE)
            if params["delta"] == 0:
                raise ConfigError(f"{where}: 'delta' must not be zero")
        else:
            mute = table.get("mute")
            if mute is True:
                mute = "on"
            if mute not in MUTE_MODES:
                raise ConfigError(f"{where}: 'mute' must be one of {', '.join(MUTE_MODES)}")
            params["mute"] = mute
    elif kind == "audio_output":
        cycle = table.get("cycle", False)
        if not isinstance(cycle, bool):
            raise ConfigError(f"{where}: 'cycle' must be true or false")
        device = _str(table, "device", where)
        if cycle:
            params["cycle"] = True
        elif device:
            params["device"] = _regex(device, where, "device")
        else:
            raise ConfigError(f"{where}: audio_output action needs 'device' or cycle = true")
    elif kind in DESKTOP_TOGGLES:
        # Stay Awake and Do Not Disturb run until pressed again, like a hold.
        if nested:
            raise ConfigError(f"{where}: a {kind} action cannot be a step of another action")
        if kind == "stay_awake":
            for name in ("inhibit", "nudge"):
                value = table.get(name, True)
                if not isinstance(value, bool):
                    raise ConfigError(f"{where}: '{name}' must be true or false")
                params[name] = value
            params["every_ms"] = _int(table, "every_ms", where, awake_default_ms(), *NUDGE_EVERY_RANGE)
    elif kind == "status":
        # Lights the key while the address answers; the press opens it.
        if nested:
            raise ConfigError(f"{where}: a status action cannot be a step of another action")
        params["url"] = _str(table, "url", where, required=True)
        params["every_ms"] = _int(table, "every_ms", where, STATUS_EVERY_RANGE[0] * 12, *STATUS_EVERY_RANGE)
        for name, default in (("insecure", False), ("open", True)):
            value = table.get(name, default)
            if not isinstance(value, bool):
                raise ConfigError(f"{where}: '{name}' must be true or false")
            params[name] = value
        expect = table.get("expect", "")
        if not isinstance(expect, str):
            raise ConfigError(f"{where}: 'expect' must be text")
        params["expect"] = expect
    elif kind == "wled":
        # The key draws the lights' state; the press changes it.
        if nested:
            raise ConfigError(f"{where}: a wled action cannot be a step of another action")
        from . import lights as lights_module
        url = _str(table, "url", where, required=True) or ""
        if not url.startswith(("http://", "https://")):
            raise ConfigError(f"{where}: 'url' must start with http:// or https://")
        params["url"] = url
        do = _str(table, "do", where, "toggle") or "toggle"
        if do not in lights_module.DOINGS:
            raise ConfigError(f"{where}: 'do' must be one of {', '.join(lights_module.DOINGS)}")
        params["do"] = do
        if do == "preset":
            params["preset"] = _int(table, "preset", where, None, 1, 250)
        elif do in ("brighter", "dimmer"):
            params["step"] = _int(table, "step", where, lights_module.STEP_DEFAULT, 1, 254)
        params["every_ms"] = _int(table, "every_ms", where, lights_module.DEFAULT_EVERY_MS, *STATUS_EVERY_RANGE)
    elif kind == "pihole":
        # The key draws today's figures and wears the blocking state as its
        # lamp; the press pauses blocking for a while, or opens the admin page.
        if nested:
            raise ConfigError(f"{where}: a pihole action cannot be a step of another action")
        from . import pihole as pihole_module
        url = _str(table, "url", where, required=True) or ""
        if not url.startswith(("http://", "https://")):
            raise ConfigError(f"{where}: 'url' must start with http:// or https://")
        params["url"] = url
        params["token_file"] = _str(table, "token_file", where) or None
        insecure = table.get("insecure", False)
        if not isinstance(insecure, bool):
            raise ConfigError(f"{where}: 'insecure' must be true or false")
        params["insecure"] = insecure
        do = _str(table, "do", where, "toggle") or "toggle"
        if do not in pihole_module.DOINGS:
            raise ConfigError(f"{where}: 'do' must be one of {', '.join(pihole_module.DOINGS)}")
        params["do"] = do
        params["seconds"] = _int(table, "seconds", where, pihole_module.DEFAULT_PAUSE_S, *pihole_module.PAUSE_RANGE)
        params["every_ms"] = _int(table, "every_ms", where, pihole_module.DEFAULT_EVERY_MS, *STATUS_EVERY_RANGE)
    elif kind == "homeassistant":
        # The key draws one Home Assistant entity's state and wears a lamp
        # for an entity that is on or off; the press toggles it, turns it on
        # or off, calls a service, or opens Home Assistant.
        if nested:
            raise ConfigError(f"{where}: a homeassistant action cannot be a step of another action")
        from . import homeassistant as ha_module
        url = _str(table, "url", where, required=True) or ""
        if not url.startswith(("http://", "https://")):
            raise ConfigError(f"{where}: 'url' must start with http:// or https://")
        params["url"] = url
        params["token_file"] = _str(table, "token_file", where) or None
        insecure = table.get("insecure", False)
        if not isinstance(insecure, bool):
            raise ConfigError(f"{where}: 'insecure' must be true or false")
        params["insecure"] = insecure
        # Not required at load, like the token file: a key being set up on
        # the page has neither yet, and the face says so until it does.
        entity = _str(table, "entity", where) or None
        if entity is not None and ("." not in entity or " " in entity):
            raise ConfigError(f"{where}: 'entity' must be an entity id such as light.lounge")
        params["entity"] = entity
        do = _str(table, "do", where, "toggle") or "toggle"
        if do not in ha_module.DOINGS:
            raise ConfigError(f"{where}: 'do' must be one of {', '.join(ha_module.DOINGS)}")
        params["do"] = do
        service = _str(table, "service", where) or None
        if do == "service" and not service:
            raise ConfigError(f"{where}: 'do' = \"service\" needs 'service', such as script.turn_on")
        if service is not None and "." not in service:
            raise ConfigError(f"{where}: 'service' must be domain.service, such as light.turn_on")
        params["service"] = service
        data = _str(table, "data", where) or None
        try:
            ha_module.parse_data(data)
        except ValueError as err:
            raise ConfigError(f"{where}: {err}") from None
        params["data"] = data
        params["every_ms"] = _int(table, "every_ms", where, ha_module.DEFAULT_EVERY_MS, *STATUS_EVERY_RANGE)
    elif kind == "synology":
        # The key draws free space, load or temperature from a Synology NAS
        # and wears its health as the lamp; the press opens DSM.
        if nested:
            raise ConfigError(f"{where}: a synology action cannot be a step of another action")
        from . import synology as synology_module
        url = _str(table, "url", where, required=True) or ""
        if not url.startswith(("http://", "https://")):
            raise ConfigError(f"{where}: 'url' must start with http:// or https://")
        params["url"] = url
        # Not required at load, like the credentials file: a key being set up
        # on the page has neither yet, and the sign in says what is missing.
        params["account"] = _str(table, "account", where)
        params["token_file"] = _str(table, "token_file", where) or None
        insecure = table.get("insecure", False)
        if not isinstance(insecure, bool):
            raise ConfigError(f"{where}: 'insecure' must be true or false")
        params["insecure"] = insecure
        show = _str(table, "show", where, "space") or "space"
        if show not in synology_module.SHOWS:
            raise ConfigError(f"{where}: 'show' must be one of {', '.join(synology_module.SHOWS)}")
        params["show"] = show
        params["volume"] = _str(table, "volume", where) or None
        do = _str(table, "do", where, "open") or "open"
        if do not in synology_module.DOINGS:
            raise ConfigError(f"{where}: 'do' must be one of {', '.join(synology_module.DOINGS)}")
        params["do"] = do
        params["every_ms"] = _int(table, "every_ms", where, synology_module.DEFAULT_EVERY_MS, *STATUS_EVERY_RANGE)
    elif kind == "weather":
        # The key draws the reading itself; the press opens a site, the
        # runner's default for the coordinates when none is written.
        if nested:
            raise ConfigError(f"{where}: a weather action cannot be a step of another action")
        url = table.get("url", "")
        if not isinstance(url, str):
            raise ConfigError(f"{where}: 'url' must be text")
        params["url"] = url.strip()
    elif kind == "system":
        # The key draws the machine's reading; the press launches a monitor,
        # the first one found on this machine when none is written.
        if nested:
            raise ConfigError(f"{where}: a system action cannot be a step of another action")
        command = table.get("command", "")
        if not isinstance(command, str):
            raise ConfigError(f"{where}: 'command' must be text")
        params["command"] = command.strip()
    elif kind == "kodi":
        # Either a shorthand word or a raw method; the address is in [kodi]
        # unless the key names its own, for a second player elsewhere.
        url = _str(table, "url", where)
        if url:
            if not url.startswith(("http://", "https://")):
                raise ConfigError(f"{where}: 'url' must start with http:// or https://")
            params["url"] = url
        token_file = _str(table, "token_file", where)
        if token_file:
            params["token_file"] = token_file
        do = _str(table, "do", where)
        if do:
            from . import kodi as kodi_module
            if do not in kodi_module.SHORTHAND:
                raise ConfigError(f"{where}: unknown kodi action '{do}', expected one of {', '.join(kodi_module.SHORTHAND)}")
            params["do"] = do
        method = _str(table, "method", where)
        if method:
            params["method"] = method
        raw_params = table.get("params")
        if raw_params is not None:
            if not isinstance(raw_params, dict):
                raise ConfigError(f"{where}: 'params' must be a table")
            params["params"] = dict(raw_params)
    elif kind == "window":
        params["match"] = _regex(_str(table, "match", where, required=True) or "", where, "match")
        operation = _str(table, "operation", where, "focus") or "focus"
        if operation not in WINDOW_OPERATIONS:
            raise ConfigError(f"{where}: 'operation' must be one of {', '.join(WINDOW_OPERATIONS)}")
        params["operation"] = operation
        command = _str(table, "command", where)
        if command:
            params["command"] = command
    return Action(type=kind, params=params)


def awake_default_ms() -> int:
    """<summary>The default nudge interval of a stay_awake action, from the awake module.</summary>
    <returns>Milliseconds.</returns>
    <remarks>Read through a function so this module does not import the
    desktop code at load, which would drag the session bus into every
    config parse.</remarks>"""
    from . import awake
    return awake.NUDGE_DEFAULT_MS


def _regex(value: str, where: str, key: str) -> str:
    """<summary>
    Text that must compile as a regular expression, returned as written.
    </summary>
    <param name="value">The pattern.</param>
    <param name="where">How to name this place in an error.</param>
    <param name="key">The field name, for the message.</param>
    <returns>The same text.</returns>
    <exception cref="ConfigError">The pattern will not compile.</exception>"""
    try:
        re.compile(value, re.IGNORECASE)
    except re.error as err:
        raise ConfigError(f"{where}: '{key}' is not a valid regular expression: {err}") from err
    return value


def _optional_keys(table: dict, where: str) -> str:
    """
    <summary>
    The optional keys text of a table, stripped; empty when absent.
    </summary>
    <param name="table">The table.</param>
    <param name="where">Location for the error message.</param>
    <returns>A string.</returns>
    <exception cref="ConfigError">When keys is present but not text.</exception>
    """
    value = table.get("keys", "")
    if not isinstance(value, str):
        raise ConfigError(f"{where}: 'keys' must be text")
    return value.strip()


def _combo(text: str, where: str) -> str:
    """<summary>
    Check a key combination now, so a typo is reported at load rather than on press.
    </summary>
    <param name="text">A combination such as "ctrl+shift+f5", possibly empty.</param>
    <param name="where">How to name this place in an error.</param>
    <returns>The combination trimmed, or "" when there was nothing to check.</returns>
    <remarks>
    The parsed form is thrown away and the text is kept, because the hotkeys
    module parses it again when the key is pressed. This is the check, not
    the conversion.

    Empty is allowed and returns empty, which is how a half configured key
    from the configuration page gets through. The hotkeys import is inside
    the function to keep the platform specific input code out of anything
    that only wants to read a config.
    </remarks>
    
    <exception cref="ConfigError">The combination names a key or a modifier
    the hotkeys module does not know.</exception>"""
    from . import hotkeys

    text = text.strip()
    if not text:
        return ""
    try:
        hotkeys.parse_combo(text)
    except hotkeys.HotkeyError as err:
        raise ConfigError(f"{where}: {err}") from err
    return text


def _check_page_targets(action: Action | None, names: set[str], where: str) -> None:
    """<summary>
    Refuse a page action that jumps to a page which does not exist.
    </summary>
    <param name="action">Any action, or None, which is ignored.</param>
    <param name="names">Every page name in this config.</param>
    <param name="where">How to name the key this action belongs to.</param>
    <remarks>
    Runs only after every page has been built, since a page may jump forwards
    to one defined later in the file. Recurses into a multi action's steps, so
    a jump buried in a step is caught as firmly as a plain one; the nesting is
    only ever one deep, so the recursion cannot run away.

    Without this, a renamed or deleted page turns into a key that does
    nothing at all when pressed, with nothing in the log to say why.
    </remarks>
    
    <exception cref="ConfigError">A page action names something that is
    neither a page nor one of PAGE_TARGETS.</exception>"""
    if action is None:
        return
    if action.type == "page":
        target = action.params["page"]
        if target not in names and target not in PAGE_TARGETS:
            raise ConfigError(f"{where}: page '{target}' does not exist")
    elif action.type == "multi":
        for step in action.params["steps"]:
            _check_page_targets(step, names, where)
    else:
        for inner in NESTED_ACTION_KEYS:
            if inner in action.params:
                _check_page_targets(action.params[inner], names, where)


def _resolve(value: str, base_dir: Path) -> Path:
    """<summary>
    Turn an image value from the file into a path on this machine.
    </summary>
    <param name="value">A ``theme:`` reference, or an absolute or relative path.</param>
    <param name="base_dir">The folder a relative path is resolved against.</param>
    <returns>A path, which may well not exist.</returns>
    <remarks>
    Never raises and never checks that the file is there. A missing picture
    draws the missing marker on the key, and refusing to load a whole config
    because one image has been moved would be far worse than one key showing
    a marker.

    Relative paths resolve against the config file's folder and not the
    working directory, so a config folder with its images beside it can be
    copied to another machine and still work. ``~`` is expanded, so a path
    written with one follows whoever is running the daemon.
    </remarks>
    """
    parsed = themes.parse_ref(value)
    if parsed is not None:
        # A shipped theme icon. Keep the intended path even when the file is
        # absent so a stale reference draws the missing marker, not a guess.
        return themes.icon_path(*parsed, must_exist=False) or themes.THEMES_DIR / "unknown.png"
    try:
        path = Path(value).expanduser()
    except RuntimeError:
        # ``~name`` for a user this machine does not have. Left unexpanded, it
        # resolves under the config folder, is not found, and draws the marker.
        path = Path(value)
    return path if path.is_absolute() else (base_dir / path)


# The document form: the same config as plain dicts and lists, which is what
# the configuration page edits as JSON. Going back to TOML uses a small
# emitter below, because the standard library can only read TOML.


def _relative(path: Path | None, base_dir: Path) -> str | None:
    """<summary>
    The shortest honest way to write a path back into the config file.
    </summary>
    <param name="path">A resolved path, or None.</param>
    <param name="base_dir">The config file's folder.</param>
    <returns>A theme reference, a relative path, or an absolute one.</returns>
    <remarks>
    The three answers are tried in that order and the first that fits wins.
    A packaged icon becomes a ``theme:`` reference so the saved config works
    on a machine where the install lives somewhere else; anything inside the
    config folder becomes relative so the folder can be moved as a unit;
    anything else stays absolute because there is no honest shorter form.

    Relative paths are written with forward slashes whatever the platform,
    which TOML and both operating systems accept, so a config saved on
    Windows still reads on Linux.
    </remarks>
    """
    if path is None:
        return None
    ref = themes.ref_for(path)
    if ref is not None:
        return ref
    try:
        return path.relative_to(base_dir).as_posix()
    except ValueError:
        return path.as_posix()


def _action_document(action: Action | None) -> dict | None:
    """<summary>
    An action as plain dicts and lists, for the configuration page.
    </summary>
    <param name="action">The action, or None.</param>
    <returns>A dict of the type and its parameters, or None.</returns>
    <remarks>
    Tuples become lists because the document form is edited as JSON, which
    has no tuple, and a tuple would not survive the round trip anyway. Steps
    are recursed into by name rather than by type, since a multi action's
    steps are the only place another action is nested.

    Whatever is in ``params`` is written out as it stands. That is only safe
    because <see cref="_parse_action"/> put it there, so nothing that cannot
    be written as TOML can have got in.
    </remarks>
    """
    if action is None:
        return None
    doc: dict[str, Any] = {"type": action.type}
    for key, value in action.params.items():
        if key == "steps":
            doc["steps"] = [_action_document(step) for step in value]
        elif key in NESTED_ACTION_KEYS:
            doc[key] = _action_document(value)
        elif isinstance(value, tuple):
            doc[key] = list(value)
        else:
            doc[key] = value
    return doc


def _lamp_document(lamp: LampSettings | None) -> dict | None:
    """<summary>A key's lamp as the page's JSON, or None for no lamp.</summary>
    <param name="lamp">The settings, or None.</param>
    <returns>A dict with every field, the credentials file only when set.</returns>"""
    if lamp is None:
        return None
    if lamp.kind == "page":
        return {"kind": "page", "page": lamp.page, "keys": [list(position) for position in lamp.keys]}
    document: dict[str, Any] = {"kind": lamp.kind, "url": lamp.url, "every_ms": lamp.every_ms,
                                "insecure": lamp.insecure, "expect": lamp.expect}
    if lamp.token_file:
        document["token_file"] = lamp.token_file
    return document


def _playing_document(playing: PlayingSource | None) -> dict | None:
    """<summary>The player a key follows as the page's JSON, or None for none.</summary>
    <param name="playing">The source, or None.</param>
    <returns>A dict with the source, and the address and credentials file for a Kodi one.</returns>"""
    if playing is None:
        return None
    document: dict[str, Any] = {"source": playing.source}
    if playing.source == "kodi" and playing.url:
        document["url"] = playing.url
        if playing.token_file:
            document["token_file"] = playing.token_file
    if playing.label != "none":
        document["label"] = playing.label
    return document


def _animation_document(animation: AnimationConfig | None) -> dict | None:
    """
    <summary>
    An animation config as the plain dict the web document carries, or None.
    </summary>
    <param name="animation">The config, or None.</param>
    <returns>A dict or None.</returns>
    """
    if animation is None:
        return None
    return {"kind": animation.kind, "colour": animation.colour, "speed": animation.speed, "fps": animation.fps}


def document_from_config(config: Config) -> dict:
    """<summary>
    A whole Config as plain dicts and lists, which is what the configuration
    page edits.
    </summary>
    <param name="config">A validated config.</param>
    <returns>A structure of nothing but dicts, lists, strings, numbers and
    booleans, ready to be serialised as JSON.</returns>
    <remarks>
    The other half of the round trip: this out, <see cref="to_toml"/> to
    write, then <see cref="parse"/> to read back, and a config that goes all
    the way round must come back the same. The tests hold that, and it is
    what stops the configuration page quietly losing a setting it does not
    know about.

    Keys are sorted by position rather than kept in file order, so a saved
    config has a predictable shape and two saves of the same config produce
    the same text. A key that is absent is written as None here and dropped
    at the TOML stage, rather than being left out now, which keeps the shape
    the page receives the same for every key.

    Paths come back as they should be written, not as they were resolved, so
    the base_dir on the config has to be the one the paths were resolved
    against or the saved file will point at the wrong folder.
    </remarks>
    """
    pages = []
    for page in config.pages:
        keys = []
        for (row, column), key in sorted(page.keys.items()):
            keys.append({
                "row": row, "column": column,
                "image": _relative(key.image, config.base_dir),
                "label": key.label,
                "action": _action_document(key.action),
                "action_long": _action_document(key.action_long),
                "action_double": _action_document(key.action_double),
                "animation": _animation_document(key.animation),
                "background": key.background,
                "mark": _mark_document(key.mark),
                "image_active": _relative(key.image_active, config.base_dir),
                "label_active": key.label_active,
                "lamp": _lamp_document(key.lamp),
                "playing": _playing_document(key.playing),
            })
        pages.append({"name": page.name, "keys": keys, "match_window": page.match_window,
                      "wallpaper": _relative(page.wallpaper, config.base_dir),
                      "changed": page.changed, "theme": page.theme})
    strip: list[Any] = []
    for tile in config.strip:
        if tile.kind == "image":
            entry: Any = {"image": _relative(tile.image, config.base_dir), "fit": tile.fit}
        elif tile.kind == "animation":
            entry = {"animation": _animation_document(tile.animation)}
        elif tile.background or tile.source != "local" or not tile.art:
            entry = {"kind": tile.kind}
            if tile.source != "local":
                entry["source"] = tile.source
                entry["url"] = tile.url
                if tile.token_file:
                    entry["token_file"] = tile.token_file
            if not tile.art:
                entry["art"] = False
        else:
            entry = tile.kind
        if tile.background and isinstance(entry, dict):
            entry["background"] = tile.background
        strip.append(entry)
    return {
        "strip_visible": {"width": config.strip_visible[0], "height": config.strip_visible[1]},
        "deck": {
            "brightness": config.deck.brightness,
            "sleep_after_minutes": config.deck.sleep_after_minutes,
            "official_software": config.deck.official_software,
            "press_flash": config.deck.press_flash,
            "background": config.deck.background,
            "long_press_ms": config.deck.long_press_ms,
            "double_press_ms": config.deck.double_press_ms,
            "follow_focus": config.deck.follow_focus,
            "focus_poll_ms": config.deck.focus_poll_ms,
            "key_pitch_x": config.deck.key_pitch_x,
            "key_pitch_y": config.deck.key_pitch_y,
            "night_brightness": config.deck.night_brightness,
            "theme": config.deck.theme,
        },
        "kodi": {
            "url": config.kodi.url,
            "token_file": config.kodi.token_file,
            "timeout_s": config.kodi.timeout_s,
        },
        "server": {
            "enabled": config.server.enabled,
            "bind": config.server.bind,
            "port": config.server.port,
            "token": config.server.token,
        },
        "tray": {
            "enabled": config.tray.enabled,
        },
        "weather": {
            "latitude": config.weather.latitude,
            "longitude": config.weather.longitude,
            "location_name": config.weather.location_name,
            "units": config.weather.units,
            "wind_units": config.weather.wind_units,
            "refresh_minutes": config.weather.refresh_minutes,
        },
        "strip": strip,
        "pages": pages,
    }


def _toml_string(value: str) -> str:
    """<summary>
    One string as a quoted TOML basic string, with everything escaped.
    </summary>
    <param name="value">Any text, including a Windows path or a label the
    user typed.</param>
    <returns>The value in double quotes, safe to paste into a TOML file.</returns>
    <remarks>
    Backslash before quote in the ordering, because escaping the quotes first
    and then the backslashes would escape the backslashes this function had
    just added and double them.

    Control characters are written as the six character escape TOML defines
    rather than being passed through, since a raw one in a basic string is
    not valid TOML and would make the file unreadable. Delete is escaped with
    them: it is not a control character by the usual test but TOML bars it
    all the same.
    </remarks>
    """
    out = ['"']
    for ch in value:
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif ord(ch) < 0x20 or ch == "\x7f":
            out.append(f"\\u{ord(ch):04X}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _toml_value(value: Any) -> str:
    """<summary>
    Any document value as the TOML text for it.
    </summary>
    <param name="value">A bool, number, string, list, tuple or dict.</param>
    <returns>The value as TOML, inline for a list or a dict.</returns>
    <remarks>
    The bool test comes before the int test and must stay there, because
    Python counts a bool as an int and ``True`` would otherwise be written as
    ``1`` and read back as a number.

    Infinity and not a number are refused rather than written. TOML can spell
    them, but nothing in a config has any business being either, so reaching
    one means something upstream went wrong and saying so beats writing a
    file that loads and then behaves strangely.

    None is never handled here: the callers drop a None value before it gets
    this far, because TOML has no way to write one.
    </remarks>
    
    <exception cref="ConfigError">The value is of a type that cannot be
    written, or is a float that is not finite.</exception>"""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise ConfigError("numbers must be finite")
        return repr(value)
    if isinstance(value, str):
        return _toml_string(value)
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(_toml_value(item) for item in value) + "]"
    if isinstance(value, dict):
        items = [f"{_toml_key(k)} = {_toml_value(v)}" for k, v in value.items() if v is not None]
        return "{ " + ", ".join(items) + " }"
    raise ConfigError(f"cannot write a value of type {type(value).__name__}")


def _toml_key(key: str) -> str:
    """
    <summary>
    A key as TOML writes it: bare when every character is allowed bare, quoted otherwise.
    </summary>
    <param name="key">The key.</param>
    <returns>A string.</returns>
    """
    if key and all(ch.isalnum() or ch in "_-" for ch in key):
        return key
    return _toml_string(key)


def _toml_lines(table: dict) -> list[str]:
    """<summary>
    A flat table as one ``key = value`` line each, dropping anything None.
    </summary>
    <param name="table">A dict of plain values, no nesting.</param>
    <returns>One line per key that has a value.</returns>
    <remarks>
    Dropping None is what turns an unset value into an absent key rather than
    into something TOML cannot write, and it is why a config saved twice does
    not grow. It also means this cannot be used to clear a setting by writing
    None over it: the line simply disappears and the default comes back.
    </remarks>
    """
    return [f"{_toml_key(k)} = {_toml_value(v)}" for k, v in table.items() if v is not None]


def to_toml(document: dict) -> str:
    """<summary>
    Write the document form back out as TOML. Comments are not kept.
    </summary>
    <param name="document">A document as built by
    <see cref="document_from_config"/>, or the same shape from the
    configuration page.</param>
    <returns>The whole file as text, ending in a single newline.</returns>
    <remarks>
    Comments and the ordering the user chose are both lost, because this
    writes the document out afresh rather than editing the file in place.
    Anyone who hand edits their config and then saves from the configuration
    page gets their comments removed, which is worth saying out loud in the
    interface and not only here.

    The output is not validated. Parse it through <see cref="parse"/> before
    it replaces a working file, so a document that would not load is caught
    while the good file is still there.

    Sections are written in a fixed order with a blank line between them, and
    the writer is small on purpose: the standard library can only read TOML,
    and nothing here needs the parts of the format a full emitter would have
    to cover.
    </remarks>
    
    <exception cref="ConfigError">The document is not an object, its pages
    are not a list, or a value cannot be written as TOML.</exception>"""
    if not isinstance(document, dict):
        raise ConfigError("document must be an object")
    lines = ["# Deckplate configuration, written by the configuration page.",
             "# Positions are row and column from the top left. See README.md for the fields.",
             ""]
    for section in ("deck", "server", "weather", "kodi", "tray"):
        table = document.get(section)
        if isinstance(table, dict) and table:
            lines.append(f"[{section}]")
            lines.extend(_toml_lines(table))
            lines.append("")
    strip = document.get("strip")
    visible = document.get("strip_visible")
    if strip is not None or visible is not None:
        lines.append("[strip]")
        if isinstance(visible, dict):
            if visible.get("width") is not None:
                lines.append(f"visible_width = {_toml_value(visible['width'])}")
            if visible.get("height") is not None:
                lines.append(f"visible_height = {_toml_value(visible['height'])}")
        if strip is not None:
            lines.append(f"tiles = {_toml_value(strip)}")
        lines.append("")
    pages = document.get("pages")
    if not isinstance(pages, list):
        raise ConfigError("'pages' must be a list")
    for page in pages:
        if not isinstance(page, dict):
            raise ConfigError("each page must be an object")
        lines.append("[[pages]]")
        lines.append(f"name = {_toml_value(page.get('name', ''))}")
        if page.get("match_window"):
            lines.append(f"match_window = {_toml_value(page['match_window'])}")
        if page.get("wallpaper"):
            lines.append(f"wallpaper = {_toml_value(page['wallpaper'])}")
        if page.get("theme"):
            lines.append(f"theme = {_toml_value(page['theme'])}")
        if page.get("changed"):
            lines.append(f"changed = {_toml_value(page['changed'])}")
        lines.append("")
        keys = page.get("keys") or []
        if not isinstance(keys, list):
            raise ConfigError("'keys' must be a list")
        for key in keys:
            if not isinstance(key, dict):
                raise ConfigError("each key must be an object")
            lines.append("[[pages.keys]]")
            for field in ("row", "column", "image", "label", "image_active", "label_active",
                          "background", "mark", "lamp", "playing", "action", "action_long", "action_double", "animation"):
                if key.get(field) is not None:
                    lines.append(f"{field} = {_toml_value(key[field])}")
            lines.append("")
    return "\n".join(lines).rstrip("\n") + "\n"
