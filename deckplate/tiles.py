"""<summary>
Draw what goes on each panel: pictures with labels, clock, date, weather, and
the calibration patterns used to work out what a panel really shows.
</summary>
<remarks>
Everything returns an upright PIL image of the key size. Orientation for the
hardware is applied later by images.encode, so nothing in this file should
ever think about the panels being mounted sideways.

The tiles drawn from a reading, the clock, the date, the weather, the
gauges, each take a ``look``, a theme's palette and finish from the looks
module. Given one, the tile is drawn in that palette at three times the
size and finished, so it matches the theme's icons; given None it is drawn
exactly as it always was. Every such function is the same shape, its
drawing as an inner ``face`` taking a size and a palette, handed to
<see cref="looks.render"/>, which is the one place the two paths part.

Two sorts of panel are drawn here and they are not interchangeable. A key is a
plain square. A strip panel is sent a square as well, but shows only a central
window of it, so its tiles are drawn small and centred with
<see cref="centred"/>, and a tile drawn at full size for a strip loses its
edges. The ``visible`` argument is what carries that window size in.

Nothing here reads the clock, the network or the config. Times, readings and
settings all arrive as arguments, which is what lets every tile be rendered in
a test at a fixed moment and compared.
</remarks>
"""

from __future__ import annotations

from datetime import datetime
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance

from . import animations, images, looks
from .config import AnimationConfig, KeyConfig, StripTile
from .media import NowPlaying
from .lights import LightState
from .pihole import PiholeReading
from .homeassistant import HomeAssistantReading
from .synology import SynologyReading
from .system import SystemReading
from .weather import Observation

# The label strip along the bottom of a picture tile. RGBA, and the only
# translucent colour here: it is composited over the picture rather than drawn
# into it, so the picture still shows through behind the text.
BAND = (0, 0, 0, 150)
SUN = (255, 200, 60)
CLOUD = (215, 222, 230)
RAIN = (110, 170, 240)
SNOW = (240, 245, 255)
BOLT = (255, 220, 80)
MUTED = (150, 165, 180)


# The default running border, drawn round a key whose hold is currently on.
# A key config can override the colour, so this is the fallback rather than
# the rule.
HOLDING = (76, 175, 125)


def key_background(key: KeyConfig | None, default: str | None = None) -> tuple[int, int, int]:
    """<summary>
    The background colour for one key: its own, else the deck wide default,
    else the built in navy.
    </summary>
    <param name="key">The key's config, or None for an empty position.</param>
    <param name="default">The page or deck wide background, as written.</param>
    <returns>An RGB tuple, always. Never None.</returns>
    <remarks>
    Both steps fall back silently, because <see cref="images.colour"/> turns
    unreadable text into the fallback rather than raising. A key that comes
    out navy when it should not has a colour the parser could not read, and
    the config is where to look, not here.
    </remarks>
    """
    if key is not None and key.background:
        return images.colour(key.background)
    return images.colour(default)


def key_tile(key: KeyConfig | None, size: int, active: bool = False,
             default_background: str | None = None,
             backdrop: Image.Image | None = None,
             mark_colour: tuple[int, int, int] | None = None,
             look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The still picture for one key, whatever the key is configured to show.
    </summary>
    <param name="key">The key's config, or None for a position with nothing
    on it.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="active">True marks a hold that is currently on, which draws
    the running border.</param>
    <param name="default_background">The page or deck wide background colour,
    used when the key names none of its own.</param>
    <param name="backdrop">This key's slice of the page's wallpaper, or None.
    It stands in for the background under a key with no picture of its own,
    so a label goes in the band on top of it as it would on a picture. A key
    with its own picture keeps that instead.</param>
    <param name="mark_colour">The running border's colour, or None for the
    built in one.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile of ``size`` square.</returns>
    <remarks>
    The order the cases are tried in is the behaviour: a picture wins over
    the wallpaper, the wallpaper wins over a label drawn large, and a label
    drawn large wins over a plain background. Reordering them changes what
    the deck shows for configs that set more than one.
    A key that is an action but shows nothing at all still gets an outline,
    so a mistyped picture path leaves a visibly live key rather than a gap
    that looks like a dead position. The one exception is a key whose
    running border is set to "none": that is somebody saying this key is to
    have no border, so it gets no outline either, which is how a key is
    hidden in a wallpaper.
    This is the still path only. A key with an animation or an animated
    picture file goes through <see cref="key_frames"/> instead, and calling
    this on one gives its first frame at best.
    </remarks>
    """
    background = key_background(key, default_background)
    accent = look.palette.accent if look is not None else images.ACCENT
    outlined = key is not None and key.mark.style != "none"
    if key is None:
        return backdrop.copy() if backdrop is not None else images.solid(background, size)
    if key.image is not None:
        tile = picture_tile(key.image, size, background)
        if key.label:
            tile = with_label(tile, key.label, look)
    elif backdrop is not None:
        tile = backdrop.copy()
        if key.label:
            tile = with_label(tile, key.label, look)
        elif outlined:
            # an action with no picture and no label still gets a visible mark
            draw = ImageDraw.Draw(tile)
            draw.rectangle([0, 0, size - 1, size - 1], outline=accent, width=2)
    elif key.label:
        # No picture: the label is the picture. Big, wrapped, filling the key.
        tile = label_tile(key.label, size, background, look)
    else:
        tile = images.solid(background, size)
        if outlined:
            # an action with no picture and no label still gets a visible mark
            draw = ImageDraw.Draw(tile)
            draw.rectangle([0, 0, size - 1, size - 1], outline=accent, width=2)
    if active:
        _draw_mark(tile, mark_colour or HOLDING)
    return tile


def _animation(config: AnimationConfig) -> animations.Animation:
    """
    <summary>
    An Animation built from its config.
    </summary>
    <param name="config">The animation config.</param>
    <returns>An Animation.</returns>
    """
    return animations.Animation(config.kind, config.colour, config.speed, config.fps)


def _draw_mark(tile: Image.Image, colour: tuple[int, int, int]) -> Image.Image:
    """<summary>
    Draw the running border and its corner dot onto a tile, in place.
    </summary>
    <param name="tile">The tile to mark. It is modified, not copied.</param>
    <param name="colour">RGB tuple for the border and the dot.</param>
    <returns>The same tile, for chaining.</returns>
    <remarks>
    In place on purpose, so a whole animation can be marked without doubling
    the memory it holds. That means the caller must own its frames: marking a
    frame handed straight out of the animation cache would stain every later
    use of it, which is why <see cref="animations.frames"/> returns copies.
    </remarks>"""
    size = tile.width
    draw = ImageDraw.Draw(tile)
    draw.rectangle([0, 0, size - 1, size - 1], outline=colour, width=4)
    r = max(4, size // 12)
    draw.ellipse([size - 3 * r, r, size - r, 3 * r], fill=colour)
    return tile


def key_frames(key: KeyConfig | None, size: int, active: bool = False,
               default_background: str | None = None,
               mark_colour: tuple[int, int, int] | None = None) -> tuple[list[Image.Image], int] | None:
    """<summary>
    The frames and rate of an animated key, or None when the key is static.
    </summary>
    <param name="key">The key's config, or None.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="active">True to draw the running border on every frame.</param>
    <param name="default_background">The page or deck wide background colour.</param>
    <param name="mark_colour">The running border's colour, or None for the
    built in one.</param>
    <returns>The frames and the frame rate, or None to say the caller should
    use <see cref="key_tile"/> instead.</returns>
    <remarks>
    None is the normal answer for most keys and is not an error. Ask here
    first and fall back to the still tile: that is the order the controller
    uses and the only way to tell the two sorts of key apart.
    A built in animation replaces the picture, except the shimmer, which
    plays over the still tile the key would otherwise show; an animated
    picture file plays as it is. The label and the running mark go on every
    frame, except that a scrolling animation is already made of the label
    and a shimmer already carries it, so both are left alone.
    A picture file that turns out to be unreadable gives None rather than
    raising, which lands the key on the still path and draws the missing
    tile there.
    There is no wallpaper here. An animated key covers its own square every
    frame, so a page wallpaper would never be seen behind it.
    </remarks>
    """
    if key is None:
        return None
    background = key_background(key, default_background)
    if key.animation is not None and key.animation.kind == "shimmer":
        still = key_tile(key, size, default_background=default_background)
        frames = animations.shimmer_frames(still, _animation(key.animation))
        fps = key.animation.fps
    elif key.animation is not None:
        frames = animations.frames(_animation(key.animation), size, key.label or "", background)
        fps = key.animation.fps
        if key.label and key.animation.kind != "scroll":
            frames = [with_label(frame, key.label) for frame in frames]
    elif key.image is not None and animations.is_animated_file(key.image):
        try:
            frames, fps = animations.file_frames(key.image, size, background)
        except animations.PICTURE_ERRORS:
            return None
        if key.label:
            frames = [with_label(frame, key.label) for frame in frames]
    else:
        return None
    if active:
        frames = [_draw_mark(frame, mark_colour or HOLDING) for frame in frames]
    return frames, fps


def strip_background(tile: StripTile, default: str | None = None) -> tuple[int, int, int]:
    """<summary>
    The background colour for one strip panel: its own, else the deck wide
    default.
    </summary>
    <param name="tile">The strip tile's config.</param>
    <param name="default">The page or deck wide background, as written.</param>
    <returns>An RGB tuple, always.</returns>
    <remarks>
    This colour does double duty on a strip: it fills the panel's own window
    and also the margin round it that the panel is sent but never shows, so
    that a tile which is a pixel out does not show a hard edge.
    </remarks>
    """
    return images.colour(tile.background) if tile.background else images.colour(default)


def strip_frames(tile: StripTile, size: int, visible: tuple[int, int] | None = None,
                 default_background: str | None = None) -> tuple[list[Image.Image], int] | None:
    """<summary>
    The frames and rate of an animated strip panel, or None when it is
    static.
    </summary>
    <param name="tile">The strip tile's config.</param>
    <param name="size">The square the panel is sent, in pixels.</param>
    <param name="visible">The window the panel actually shows, in pixels, or
    None to treat the whole square as visible.</param>
    <param name="default_background">The page or deck wide background colour.</param>
    <returns>The frames and the frame rate, or None for a static panel.</returns>
    <remarks>
    The frames are rendered at the smaller of the visible window's two sides
    and then centred in the full square, so the animation stays inside what
    the panel shows. Rendering at ``size`` instead is the mistake that makes
    an animation look cropped on the strip but correct in the preview.
    A picture file that cannot be read gives None, which puts the panel on
    the still path.
    </remarks>
    """
    width, height = visible if visible else (size, size)
    width, height = min(width, size), min(height, size)
    inner = min(width, height)
    background = strip_background(tile, default_background)
    if tile.kind == "animation" and tile.animation is not None:
        frames = animations.frames(_animation(tile.animation), inner, "", background)
        return [centred(frame, size, background) for frame in frames], tile.animation.fps
    if tile.kind == "image" and tile.image is not None and animations.is_animated_file(tile.image):
        try:
            frames, fps = animations.file_frames(tile.image, inner if tile.fit else size, background)
        except animations.PICTURE_ERRORS:
            return None
        if tile.fit:
            frames = [centred(frame, size, background) for frame in frames]
        return frames, fps
    return None


def flash_tile(tile: Image.Image) -> Image.Image:
    """<summary>
    The pressed look: the tile brightened with a light border round it.
    </summary>
    <param name="tile">The tile as it normally looks.</param>
    <returns>A new tile. The original is not changed.</returns>
    <remarks>
    Brightening rather than replacing means this works on any tile, picture
    or label or animation frame alike, with no knowledge of what is on it.
    A tile that is already near white barely changes, which is what the
    border is there to cover.
    Shown for a moment and then replaced by the normal tile, so whatever
    draws this owes the deck the redraw that puts it back.
    </remarks>
    """
    bright = ImageEnhance.Brightness(tile).enhance(1.7)
    draw = ImageDraw.Draw(bright)
    draw.rectangle([0, 0, bright.width - 1, bright.height - 1], outline=images.FOREGROUND, width=3)
    return bright


def picture_tile(path: Path, size: int, background: tuple[int, int, int] = images.BACKGROUND) -> Image.Image:
    """<summary>
    A picture file scaled to fit one key, centred on the background with the
    aspect ratio kept.
    </summary>
    <param name="path">The picture file.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="background">RGB tuple to letterbox against.</param>
    <returns>An upright tile of ``size`` square, always. Never None.</returns>
    <remarks>
    An unreadable file draws <see cref="missing_tile"/> instead of raising,
    because a page with one bad path in it should come up with one obviously
    wrong key rather than not come up at all.
    This is the step that keeps a picture from being squashed: the encoder
    squares whatever it is given without regard for the aspect ratio, so a
    picture that reaches it without coming through here comes out stretched.
    Scaling is down only. A picture smaller than the key is centred at its
    own size rather than blown up.
    </remarks>
    """
    tile = images.solid(background, size)
    try:
        with Image.open(path) as source:
            picture = source.convert("RGBA")
    except animations.PICTURE_ERRORS:
        return missing_tile(path, size)
    picture.thumbnail((size, size), Image.Resampling.LANCZOS)
    offset = ((size - picture.width) // 2, (size - picture.height) // 2)
    tile.paste(picture, offset, picture)
    return tile


def missing_tile(path: Path, size: int) -> Image.Image:
    """<summary>
    The stand in for a picture that could not be read: a dark red tile with a
    question mark and the file name.
    </summary>
    <param name="path">The file that failed. Only its name is shown.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <returns>An upright tile.</returns>
    <remarks>
    Loud on purpose. A missing picture is a config fault the user can fix,
    and it should be obvious on the deck at a glance rather than looking like
    an empty key.
    Only the file name goes on the tile, never the full path, so a photograph
    of the deck never carries the folders it came from.
    </remarks>
    """
    tile = images.solid((60, 20, 20), size)
    draw = ImageDraw.Draw(tile)
    draw.text((size / 2, size / 2), "?", fill=images.FOREGROUND, font=images.load_font(int(size * 0.5)), anchor="mm")
    return with_label(tile, path.name)


LABEL_MAX_LINES = 4
LABEL_LINE_SPACING = 1.15
LABEL_MIN_FONT = 9
# The fewest lines win as long as the text stays at least this share of the
# key tall; below it, another line is better than smaller print.
LABEL_COMFORTABLE = 0.18


def _wrap(paragraphs: list[list[str]], font, width: int, probe: ImageDraw.ImageDraw) -> list[str]:
    """<summary>
    Greedy word wrap of each paragraph at one fixed font.
    </summary>
    <param name="paragraphs">Each paragraph already split into words. An
    empty paragraph is skipped rather than becoming a blank line.</param>
    <param name="font">The font to measure with, which must be the one the
    text will actually be drawn in.</param>
    <param name="width">The width to wrap to, in pixels.</param>
    <param name="probe">A throwaway draw handle used only for measuring.</param>
    <returns>The wrapped lines, in order.</returns>
    <remarks>
    A single word wider than ``width`` is kept whole and put on its own line
    rather than being broken, so the answer can be wider than asked for. The
    caller is expected to check the result actually fits, which is what
    <see cref="label_lines"/> does when it tries each font size.
    </remarks>
    """
    lines: list[str] = []
    for words in paragraphs:
        if not words:
            continue
        current = words[0]
        for word in words[1:]:
            candidate = f"{current} {word}"
            left, _, right, _ = probe.textbbox((0, 0), candidate, font=font)
            if right - left <= width:
                current = candidate
            else:
                lines.append(current)
                current = word
        lines.append(current)
    return lines


def label_lines(label: str, size: int) -> tuple[list[str], int]:
    """<summary>
    Wrap a label into the lines and font size that best fill a key.
    </summary>
    <param name="label">The text as the user typed it.</param>
    <param name="size">The key's pixel size; the page passes a multiple of it.</param>
    <returns>The lines and the font size that fits them.</returns>
    <remarks>
    Words wrap onto new lines and a newline in the label forces a break. The
    fewest lines win while the font stays at least LABEL_COMFORTABLE of the key
    tall, so "Vol +" stays on one line rather than splitting for the sake of
    bigger print; past that, more lines beat smaller print, so "Request Hangar
    Access" goes one word per line. Never more than LABEL_MAX_LINES and never
    below LABEL_MIN_FONT. A single word wider than the key at the smallest
    font is kept whole and drawn clipped rather than split.
    Both the text and a literal backslash n in it are treated as a line
    break, because a config file written by hand is where these labels come
    from and both spellings turn up.
    Measuring is the cost here: every font size tried wraps the whole label
    again. It is called once per key when a page is prepared, never while the
    deck is running.
    </remarks>
    """
    pad = max(3, size // 16)
    width = size - 2 * pad
    height = size - 2 * pad
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    paragraphs = [p.split() for p in label.replace("\\n", "\n").split("\n")]
    if not any(paragraphs):
        return [], LABEL_MIN_FONT
    largest = max(LABEL_MIN_FONT, int(size * 0.34))
    comfortable = max(LABEL_MIN_FONT, int(size * LABEL_COMFORTABLE))

    def best_for(max_lines: int) -> tuple[list[str], int] | None:
        """<summary>
        The largest font whose wrap fits within ``max_lines`` lines, if any.
        </summary>
        <param name="max_lines">The most lines allowed.</param>
        <returns>The lines and font size, or None when nothing fits.</returns>
        <remarks>
        Walks down from the largest font one pixel at a time and takes the
        first that fits, so it is linear in the font range rather than clever.
        At these sizes that is a few dozen measurements and is not worth
        bisecting: the result would be the same and harder to follow.
        Three things have to hold before a size is accepted: the line count,
        the total height, and every single line fitting the width, because
        the wrap keeps an over wide word whole rather than breaking it.
        </remarks>
        """
        for font_size in range(largest, LABEL_MIN_FONT - 1, -1):
            font = images.load_font(font_size)
            lines = _wrap(paragraphs, font, width, probe)
            if len(lines) > max_lines or len(lines) * font_size * LABEL_LINE_SPACING > height:
                continue
            if any(probe.textbbox((0, 0), line, font=font)[2] > width for line in lines):
                continue
            return lines, font_size
        return None

    fallback: tuple[list[str], int] | None = None
    for max_lines in range(1, LABEL_MAX_LINES + 1):
        found = best_for(max_lines)
        if found is None:
            continue
        if found[1] >= comfortable:
            return found
        if fallback is None or found[1] > fallback[1]:
            fallback = found
    if fallback is not None:
        return fallback
    # nothing fits even at the smallest font: one word too wide, kept whole
    font = images.load_font(LABEL_MIN_FONT)
    return _wrap(paragraphs, font, width, probe), LABEL_MIN_FONT


def label_tile(label: str, size: int, background: tuple[int, int, int] | None = None,
               look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The label alone, wrapped and centred, filling the whole face of a key.
    </summary>
    <param name="label">The text as the user typed it.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile.</returns>
    <remarks>
    This is what a key with no picture looks like, and it is deliberately
    different from <see cref="with_label"/>: there the label is a caption in
    a band over a picture, here it is the picture.
    A label that is nothing but whitespace gives a plain background rather
    than an empty box, which is the same thing an empty label does.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The label drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        lines, font_size = label_lines(label, size)
        if not lines:
            return tile
        draw = ImageDraw.Draw(tile)
        font = images.load_font(font_size)
        step = font_size * LABEL_LINE_SPACING
        top = size / 2 - step * (len(lines) - 1) / 2
        for index, line in enumerate(lines):
            draw.text((size / 2, top + index * step), line, fill=p.foreground, font=font, anchor="mm")
        return tile
    return looks.render(face, size, background, look)


# The ring a live key wears: its width as a share of the key, its inset
# from the edge, the track it runs on, and the colour it turns when a timer
# has just finished.
RING_WIDTH = 0.07
RING_INSET = 2
RING_TRACK = (255, 255, 255, 40)
ALERT = (232, 96, 96)


def live_tile(key: KeyConfig, size: int, text: str, ring: float | None,
              ring_colour: tuple[int, int, int] | None = None,
              default_background: str | None = None,
              backdrop: Image.Image | None = None,
              look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The face of a key that shows a live value: a timer's clock, a stopwatch,
    a count.
    </summary>
    <param name="key">The key's config, for its picture, label and background.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="text">The live value, drawn big.</param>
    <param name="ring">How much of the ring round the edge to draw, 0 to 1,
    or None for none.</param>
    <param name="ring_colour">The ring's colour, or None for the accent.</param>
    <param name="default_background">The page or deck wide background colour.</param>
    <param name="backdrop">This key's slice of the page's wallpaper, or None.</param>
    <param name="look">The theme's look for the text face and the band, or None.</param>
    <returns>An upright tile of ``size`` square.</returns>
    <remarks>
    The live text takes the place the label normally has. With a picture
    it goes in the band along the bottom, the picture staying the face of
    the key; without one it is the face, drawn as large as it fits, and the
    key's own label, if any, moves into the band underneath it so a counter
    called "Deaths" still says so.

    The ring goes on before the band and not after it. Drawn last it cut
    straight through the text in the band, which is the half of the key that
    has to be readable; the band is translucent, so with the order this way
    round the ring still shows through it and the text stays clean. On a key
    with no band the two do not meet at all.

    The ring is a share of the key rather than a pixel width, so it reads
    the same on the deck and in the page's larger previews.
    </remarks>
    """
    background = key_background(key, default_background)
    band = None
    if key.image is not None:
        tile = picture_tile(key.image, size, background)
        band = text
    else:
        tile = _text_face(text, size, background, backdrop, look)
        band = key.label or None
    if ring is not None:
        tile = with_ring(tile, ring, ring_colour or images.ACCENT)
    if band:
        tile = with_label(tile, band, look)
    return tile


def _text_face(text: str, size: int, background: tuple[int, int, int],
               backdrop: Image.Image | None, look: looks.Look | None = None) -> Image.Image:
    """<summary>The text drawn large over a plain background or the wallpaper slice.</summary>
    <param name="text">The text.</param>
    <param name="size">Tile size.</param>
    <param name="background">RGB behind the text when there is no backdrop.</param>
    <param name="backdrop">The wallpaper slice, or None.</param>
    <param name="look">The theme's look, honoured only without a backdrop: a
    wallpaper is the user's own picture and is not put through a finish.</param>
    <returns>An upright tile.</returns>"""
    if backdrop is None:
        return label_tile(text, size, background, look)
    tile = backdrop.copy()
    lines, font_size = label_lines(text, size)
    if lines:
        draw = ImageDraw.Draw(tile)
        font = images.load_font(font_size)
        step = font_size * LABEL_LINE_SPACING
        top = size / 2 - step * (len(lines) - 1) / 2
        for index, line in enumerate(lines):
            draw.text((size / 2, top + index * step), line, fill=images.FOREGROUND, font=font, anchor="mm")
    return tile


def with_mark(tile: Image.Image, colour: tuple[int, int, int]) -> Image.Image:
    """<summary>
    A copy of a tile wearing the running border.
    </summary>
    <param name="tile">The tile. It is not modified.</param>
    <param name="colour">The border's RGB colour.</param>
    <returns>A new tile the same size.</returns>
    <remarks>For a tile built outside <see cref="key_tile"/>, such as a live
    face, which draws the border itself for everything else.</remarks>
    """
    return _draw_mark(tile.copy(), colour)


# The empty part of a bar on the system tile, a shade above the navy.
BAR_TRACK = (44, 54, 70)
LIGHTS_FLOOR = 0.35  # the dimmest a lit key's colour is drawn, as a share of full

# The status dot in a key's top right corner: up, down and not yet asked.
DOT_UP = (76, 175, 125)
DOT_DOWN = (232, 96, 96)
DOT_UNKNOWN = (120, 130, 140)
# A page lamp whose keys disagree: some green, some red or grey.
DOT_MIXED = (235, 160, 60)
DOT_RADIUS = 0.085
DOT_INSET = 0.13


def with_dot(tile: Image.Image, colour: tuple[int, int, int]) -> Image.Image:
    """<summary>
    A copy of a tile with a small round lamp in its top right corner.
    </summary>
    <param name="tile">The tile. It is not modified.</param>
    <param name="colour">The lamp's RGB colour, one of the DOT constants.</param>
    <returns>A new tile the same size.</returns>
    <remarks>
    How a status key shows whether its address answers without giving up
    its picture: a lamp the size of a fingertip, with a dark rim so it reads
    on a light picture as well as on the navy. Drawn last, over everything,
    so a label band or a ring never covers it.
    </remarks>
    """
    out = tile.copy()
    draw = ImageDraw.Draw(out)
    size = out.width
    r = max(3, round(size * DOT_RADIUS))
    cx, cy = size - round(size * DOT_INSET), round(size * DOT_INSET)
    draw.ellipse([cx - r - 2, cy - r - 2, cx + r + 2, cy + r + 2], fill=(16, 22, 32))
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=colour)
    return out


def with_ring(tile: Image.Image, fraction: float, colour: tuple[int, int, int]) -> Image.Image:
    """<summary>
    Draw a progress ring round the edge of a tile, clockwise from the top.
    </summary>
    <param name="tile">The tile to draw on. It is not modified.</param>
    <param name="fraction">How much of the ring to draw, 0 to 1. Clamped.</param>
    <param name="colour">The ring's RGB colour.</param>
    <returns>A new RGB tile the same size.</returns>
    <remarks>
    A faint full track is drawn under the coloured arc so the eye can see
    how much is gone as well as how much is left. Starting at the top and
    running clockwise is the convention of every clock face, and a timer
    that ran anticlockwise would read as counting up.

    Drawn on an RGBA layer and composited, so the track is translucent over
    whatever the tile shows rather than a solid grey band.
    </remarks>
    """
    size = tile.width
    share = max(0.0, min(1.0, fraction))
    width = max(3, round(size * RING_WIDTH))
    # Pillow draws an arc's width inward from the box, so the box is the
    # ring's outer edge and the inset alone keeps it off the tile's edge.
    box = [RING_INSET, RING_INSET, size - 1 - RING_INSET, size - 1 - RING_INSET]
    overlay = Image.new("RGBA", tile.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    draw.ellipse(box, outline=RING_TRACK, width=width)
    if share > 0:
        draw.arc(box, -90, -90 + 360 * share, fill=colour + (255,), width=width)
    return Image.alpha_composite(tile.convert("RGBA"), overlay).convert("RGB")


def with_label(tile: Image.Image, label: str, look: looks.Look | None = None) -> Image.Image:
    """<summary>
    Put a translucent band along the bottom of a tile with the label in it.
    </summary>
    <param name="tile">The picture to caption. It is not modified.</param>
    <param name="label">The caption text.</param>
    <param name="look">The theme's look, for the colour of the band's text, or None.</param>
    <returns>A new RGB tile the same size.</returns>
    <remarks>
    One line only, shrunk to fit and never wrapped: the band is a caption on
    a picture, not the face of the key, and a long name simply comes out
    small. Where the label should be the whole tile, use
    <see cref="label_tile"/>.
    The band is composited rather than drawn, so the picture still shows
    faintly through it. That is what keeps a dark picture from looking like
    it has a solid block cut out of it.
    Comes back as RGB whatever went in, because the deck has no alpha and the
    encoder would drop it anyway.
    </remarks>
    """
    size = tile.width
    band_height = max(16, int(size * 0.26))
    overlay = Image.new("RGBA", tile.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    draw.rectangle([0, size - band_height, size, size], fill=BAND)
    font = images.load_font(_fit_font_size(label, size - 6, int(band_height * 0.7)))
    ink = look.palette.foreground if look is not None else images.FOREGROUND
    draw.text((size / 2, size - band_height / 2), label, fill=ink, font=font, anchor="mm")
    return Image.alpha_composite(tile.convert("RGBA"), overlay).convert("RGB")


def _fit_font_size(text: str, width: int, start: int) -> int:
    """<summary>
    The largest font size at or below ``start`` whose text fits the width.
    </summary>
    <param name="text">The single line to measure.</param>
    <param name="width">The width to fit, in pixels.</param>
    <param name="start">The size to start from and never exceed.</param>
    <returns>A size between 8 and ``start``.</returns>
    <remarks>
    The floor of 8 is real: text that still does not fit at 8 pixels is
    returned at 8 and drawn clipped, on the grounds that unreadably small is
    no better than cut off. Callers get no signal that this happened.
    </remarks>
    """
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    size = start
    while size > 8:
        font = images.load_font(size)
        left, _, right, _ = probe.textbbox((0, 0), text, font=font)
        if right - left <= width:
            break
        size -= 1
    return size


def clock_tile(now: datetime, size: int, background: tuple[int, int, int] | None = None,
               look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The time as a tile: hours and minutes, centred, 24 hour.
    </summary>
    <param name="now">The moment to show. Passed in rather than read here so
    the tile can be rendered at a fixed time in a test.</param>
    <param name="size">The tile size in pixels. On a strip panel this is the
    visible window, not the square the panel is sent.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile.</returns>
    <remarks>
    No seconds, and that is a hardware decision rather than a taste one: a
    seconds display means sending an image to the deck every second for as
    long as it is on.
    Whoever draws this owes the redraw that keeps it right, once a minute,
    and <see cref="strip_signature"/> is what tells them the minute has
    turned.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The time drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        draw.text((size / 2, size / 2), now.strftime("%H:%M"), fill=p.foreground,
                  font=images.load_font(int(size * 0.34)), anchor="mm")
        return tile
    return looks.render(face, size, background, look)


def date_tile(now: datetime, size: int, background: tuple[int, int, int] | None = None,
              look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The date as a tile: weekday, day of the month, month, stacked.
    </summary>
    <param name="now">The moment to show, passed in rather than read here.</param>
    <param name="size">The tile size in pixels, the visible window on a
    strip panel.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile.</returns>
    <remarks>
    Day before month, because the whole project is en-GB, and the three parts
    are drawn separately so the day of the month can be much larger than the
    rest. The weekday and month names come from the machine's locale through
    strftime, so a machine set to another language shows them in it.
    Changes once a day, and the redraw is the caller's job.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The date drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        draw.text((size / 2, size * 0.30), now.strftime("%a"), fill=p.muted,
                  font=images.load_font(int(size * 0.20)), anchor="mm")
        draw.text((size / 2, size * 0.56), now.strftime("%d"), fill=p.foreground,
                  font=images.load_font(int(size * 0.36)), anchor="mm")
        draw.text((size / 2, size * 0.82), now.strftime("%b"), fill=p.muted,
                  font=images.load_font(int(size * 0.20)), anchor="mm")
        return tile
    return looks.render(face, size, background, look)


def weather_tile(observation: Observation | None, size: int, location_name: str = "",
                 background: tuple[int, int, int] | None = None,
                 look: looks.Look | None = None) -> Image.Image:
    """<summary>
    A weather reading as a tile: glyph, temperature, and a short caption.
    </summary>
    <param name="observation">The reading, or None before the first one has
    arrived or after every attempt has failed.</param>
    <param name="size">The tile size in pixels, the visible window on a
    strip panel.</param>
    <param name="location_name">Accepted for the caller's convenience and
    not drawn: the place is chosen once in the settings and there is no room
    for it beside the reading.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always. Never None.</returns>
    <remarks>
    None draws a quiet "no weather" rather than an error or a blank, because
    it is the normal state for the first few seconds after the daemon starts
    and it must not look like a fault.
    The caption is shrunk to fit and never wrapped, so a long label comes out
    small rather than spilling over the edge.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The reading drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        if observation is None:
            draw.text((size / 2, size * 0.42), "no", fill=p.muted, font=images.load_font(int(size * 0.2)), anchor="mm")
            draw.text((size / 2, size * 0.62), "weather", fill=p.muted, font=images.load_font(int(size * 0.2)), anchor="mm")
            return tile
        draw_icon(draw, observation.icon, size * 0.5, size * 0.32, size * 0.18, p)
        draw.text((size / 2, size * 0.68), observation.temperature_text, fill=p.foreground,
                  font=images.load_font(int(size * 0.26)), anchor="mm")
        caption = observation.label
        font = images.load_font(_fit_font_size(caption, size - 6, int(size * 0.14)))
        draw.text((size / 2, size * 0.90), caption, fill=p.muted, font=font, anchor="mm")
        return tile
    return looks.render(face, size, background, look)


def weather_key_tile(observation: Observation | None, size: int,
                     background: tuple[int, int, int] | None = None, labelled: bool = False,
                     look: looks.Look | None = None) -> Image.Image:
    """<summary>
    A key's face for the weather: the conditions glyph, the temperature and the wind.
    </summary>
    <param name="observation">The reading, or None before the first one.</param>
    <param name="size">The key size in pixels.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="labelled">True when a label band will go along the bottom,
    which squeezes the three lines into the space above it.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    The same reading the strip's weather panel draws, laid out for a key,
    which is wider than the panel's window and sits behind a label band: the
    glyph takes the top, the temperature the middle and the wind the line
    under it. No reading draws the quiet "no weather", as the panel does.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The reading drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        room = size * (0.74 if labelled else 1.0)  # the band takes the bottom 26 percent
        if observation is None:
            draw.text((size / 2, room * 0.5), "no weather", fill=p.muted, font=images.load_font(int(size * 0.14)), anchor="mm")
            return tile
        draw_icon(draw, observation.icon, size * 0.5, room * 0.24, room * 0.15, p)
        draw.text((size / 2, room * 0.55), observation.temperature_text, fill=p.foreground,
                  font=images.load_font(int(room * 0.24)), anchor="mm")
        wind = observation.wind_text
        font = images.load_font(_fit_font_size(wind, size - 8, int(room * 0.15)))
        draw.text((size / 2, room * 0.8), wind, fill=p.muted, font=font, anchor="mm")
        return tile
    return looks.render(face, size, background, look)


def playing_tile(reading: NowPlaying | None, size: int,
                 background: tuple[int, int, int] = images.BACKGROUND,
                 art: Image.Image | None = None) -> Image.Image:
    """<summary>
    What the media player is playing: a play or pause mark, the title and the
    artist, over the picture of it when there is one.
    </summary>
    <param name="reading">The player's state, or None when no player is open.</param>
    <param name="size">The tile size in pixels, the visible window on a strip panel.</param>
    <param name="background">RGB tuple behind everything.</param>
    <param name="art">The picture of what is playing, or None for text alone.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    The title gets the larger line and is shrunk to fit rather than wrapped,
    because a panel is too small for two lines of title and a name cut short
    reads better than one broken mid word. No player at all draws a quiet
    "nothing playing", the same way the weather tile says it has none.

    With a picture, it fills the square, cropped to the middle, and the
    text sits on a dark band across the bottom with the play or pause mark
    small in the top left corner, so the picture reads first and the words
    still do.
    </remarks>
    """
    if reading is not None and art is not None:
        return _playing_with_art(reading, size, art)
    tile = images.solid(background, size)
    draw = ImageDraw.Draw(tile)
    if reading is None:
        draw.text((size / 2, size * 0.42), "nothing", fill=MUTED, font=images.load_font(int(size * 0.18)), anchor="mm")
        draw.text((size / 2, size * 0.62), "playing", fill=MUTED, font=images.load_font(int(size * 0.18)), anchor="mm")
        return tile
    cx, cy, r = size * 0.5, size * 0.24, size * 0.11
    if reading.playing:
        draw.polygon([(cx - r * 0.8, cy - r), (cx + r, cy), (cx - r * 0.8, cy + r)], fill=images.ACCENT)
    else:
        for dx in (-r * 0.7, r * 0.25):
            draw.rectangle([cx + dx, cy - r, cx + dx + r * 0.45, cy + r], fill=MUTED)
    title = reading.title or reading.player or "unknown"
    font = images.load_font(_fit_font_size(title, size - 6, int(size * 0.2)))
    draw.text((size / 2, size * 0.55), title, fill=images.FOREGROUND, font=font, anchor="mm")
    if reading.artist:
        font = images.load_font(_fit_font_size(reading.artist, size - 6, int(size * 0.15)))
        draw.text((size / 2, size * 0.82), reading.artist, fill=MUTED, font=font, anchor="mm")
    return tile


def picture_face(art: Image.Image, size: int) -> Image.Image:
    """<summary>A picture as the whole face of a key, cover cropped to the square.</summary>
    <param name="art">The picture, any size.</param>
    <param name="size">The key size in pixels.</param>
    <returns>An upright RGB tile of ``size`` square.</returns>
    <remarks>Scaled so the shorter side fills the square and the longer
    side's overflow is cut equally from both ends: a poster loses its top
    and bottom, a wide picture its sides, and the middle of either shows.
    The playing panel's picture form crops the same way.</remarks>"""
    scale = size / min(art.width, art.height)
    scaled = art.resize((max(size, round(art.width * scale)), max(size, round(art.height * scale))), Image.Resampling.LANCZOS)
    left, top = (scaled.width - size) // 2, (scaled.height - size) // 2
    return scaled.crop((left, top, left + size, top + size)).convert("RGB")


def playing_caption(reading: NowPlaying) -> str:
    """<summary>The words that name what is playing, for a band or a scroll.</summary>
    <param name="reading">The player's state.</param>
    <returns>The title, with the artist or show in brackets when there is one.</returns>"""
    title = reading.title or reading.player or "unknown"
    return f"{title} ({reading.artist})" if reading.artist else title


def scrolling_label_frames(tile: Image.Image, text: str, fps: int = 20, speed: float = 40.0) -> tuple[list[Image.Image], int] | None:
    """<summary>
    The caption band of <see cref="with_label"/> with its text sliding along,
    for a name too long to fit; None when the name fits as it is.
    </summary>
    <param name="tile">The picture to caption. It is not modified.</param>
    <param name="text">The caption.</param>
    <param name="fps">Frames a second the loop plays at.</param>
    <param name="speed">Pixels a second the text moves, whatever the rate.</param>
    <returns>(frames, fps), or None to say the caller should use
    <see cref="with_label"/> and a still.</returns>
    <remarks>
    The same band as the still caption, so a key looks the same whether its
    name fits or scrolls. The travel is the text width plus a whole key, so
    the text leaves one edge before returning at the other, and the first
    frame starts the text at the left edge so a still of it still reads.
    Capped at 600 frames, as the scrolling label animation is.
    </remarks>
    """
    size = tile.width
    band_height = max(16, int(size * 0.26))
    font = images.load_font(int(band_height * 0.7))
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    left, top, right, bottom = probe.textbbox((0, 0), text, font=font)
    width = right - left
    if width <= size - 6:
        return None
    travel = width + size
    step = max(1, int(round(speed / max(1, fps))))
    count = max(4, min(600, travel // step))
    base = tile.convert("RGBA")
    y = size - band_height / 2 - (top + bottom) / 2
    frames = []
    for i in range(count):
        overlay = Image.new("RGBA", tile.size, (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        draw.rectangle([0, size - band_height, size, size], fill=BAND)
        x = size - (i * step + size - 3) % travel
        draw.text((x - left, y), text, fill=images.FOREGROUND, font=font)
        frames.append(Image.alpha_composite(base, overlay).convert("RGB"))
    return frames, fps


def _playing_with_art(reading: NowPlaying, size: int, art: Image.Image) -> Image.Image:
    """<summary>The playing tile's other form: the picture, a band, the words.</summary>
    <param name="reading">The player's state.</param>
    <param name="size">The tile size in pixels.</param>
    <param name="art">The picture, any size.</param>
    <returns>An upright tile of ``size`` square.</returns>
    <remarks>Cover cropped: scaled so the shorter side fills the square and
    the longer side's overflow is cut equally from both ends, so a poster
    loses its top and bottom and a wide picture its sides, and the middle
    of either is what shows.</remarks>"""
    tile = picture_face(art, size).convert("RGBA")
    band = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    band_draw = ImageDraw.Draw(band)
    band_draw.rectangle([0, round(size * 0.6), size, size], fill=(0, 0, 0, 165))
    r = size * 0.07
    cx, cy = size * 0.14, size * 0.14
    band_draw.ellipse([cx - r * 1.6, cy - r * 1.6, cx + r * 1.6, cy + r * 1.6], fill=(0, 0, 0, 150))
    tile = Image.alpha_composite(tile, band)
    draw = ImageDraw.Draw(tile)
    if reading.playing:
        draw.polygon([(cx - r * 0.8, cy - r), (cx + r, cy), (cx - r * 0.8, cy + r)], fill=images.ACCENT)
    else:
        for dx in (-r * 0.7, r * 0.25):
            draw.rectangle([cx + dx, cy - r, cx + dx + r * 0.45, cy + r], fill=images.FOREGROUND)
    title = reading.title or reading.player or "unknown"
    font = images.load_font(_fit_font_size(title, size - 6, int(size * 0.17)))
    draw.text((size / 2, size * 0.73), title, fill=images.FOREGROUND, font=font, anchor="mm")
    if reading.artist:
        font = images.load_font(_fit_font_size(reading.artist, size - 6, int(size * 0.13)))
        draw.text((size / 2, size * 0.89), reading.artist, fill=MUTED, font=font, anchor="mm")
    return tile.convert("RGB")


def system_tile(reading: SystemReading | None, size: int,
                background: tuple[int, int, int] | None = None, labelled: bool = False,
                look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The machine at a glance: temperature on top, then a processor bar and a memory bar.
    </summary>
    <param name="reading">The latest reading, or None before the first one.</param>
    <param name="size">The tile size in pixels, the visible window on a strip panel.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="labelled">True when a label band will go along the bottom,
    which squeezes the rows into the space above it, for a key.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    A value the machine could not give is drawn as a dash and an empty bar,
    so a box with no temperature sensor still shows its load. The bars turn
    red past 90 percent, which is the only colour rule here.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The reading drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        room = size * (0.74 if labelled else 1.0)  # the band takes the bottom 26 percent
        temp = reading.temperature_c if reading is not None else None
        draw.text((size / 2, room * 0.18), f"{temp}°C" if temp is not None else "--°C",
                  fill=p.foreground, font=images.load_font(int(room * 0.26)), anchor="mm")
        small = images.load_font(int(room * 0.11))
        rows = (("CPU", reading.cpu_percent if reading is not None else None, 0.4),
                ("MEM", reading.memory_percent if reading is not None else None, 0.7))
        left, right = size * 0.34, size * 0.94
        for name, value, y in rows:
            top, bottom = room * y, room * (y + 0.12)
            draw.text((size * 0.04, (top + bottom) / 2), name, fill=p.muted, font=small, anchor="lm")
            draw.rectangle([left, top, right, bottom], fill=p.track)
            if value is not None:
                colour = p.alert if value >= 90 else p.accent
                draw.rectangle([left, top, left + (right - left) * value / 100, bottom], fill=colour)
                draw.text((right, bottom + 1), f"{value}%", fill=p.muted, font=images.load_font(int(room * 0.1)), anchor="ra")
        return tile
    return looks.render(face, size, background, look)


def lights_tile(state: LightState | None, size: int,
                background: tuple[int, int, int] | None = None, labelled: bool = False,
                look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The lights at a glance: their own colour behind a lamp, lit or dark,
    with the brightness as a bar and a percentage.
    </summary>
    <param name="state">The latest state, or None when unknown or unreachable.</param>
    <param name="size">The tile size in pixels.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="labelled">True when a label band will go along the bottom,
    which squeezes everything into the space above it.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    While the lights are on, the key's background is their first colour,
    scaled by the brightness so a dim setting reads dim, with a floor so a
    low setting is still visibly the colour. A colour too dark to show, or
    black, leaves the plain background. The lamp has a dark rim so it reads
    on any colour. An unknown state draws a grey lamp, a dash and an empty
    bar, so a device that has gone away is not mistaken for one that is off.
    </remarks>
    """
    lit = state is not None and state.on
    back = background
    if lit:
        level = LIGHTS_FLOOR + (1 - LIGHTS_FLOOR) * state.brightness / 255
        candidate = tuple(int(c * level) for c in state.colour)
        if max(candidate) >= 40:
            back = candidate
    return looks.render(lambda size, p: _lights_face(state, size, p, lit, labelled), size, back, look)


def _lights_face(state: LightState | None, size: int, p: looks.Palette, lit: bool, labelled: bool) -> Image.Image:
    """<summary>The lights drawn at one size in one palette.</summary>
    <param name="state">The latest state, or None.</param>
    <param name="size">The size to draw at.</param>
    <param name="p">The colours, with the lights' own colour as the ground while they are on.</param>
    <param name="lit">Whether the lights are on.</param>
    <param name="labelled">True when a label band will take the bottom.</param>
    <returns>An RGB tile.</returns>"""
    back = p.background
    tile = images.solid(back, size)
    draw = ImageDraw.Draw(tile)
    room = size * (0.74 if labelled else 1.0)
    cx, cy, r = size / 2, room * 0.36, room * 0.19
    rim = (16, 22, 32)
    bulb = p.foreground if lit else (p.muted if state is not None else p.track)
    width = max(2, int(r * 0.16))
    draw.ellipse([cx - r - width, cy - r - width, cx + r + width, cy + r + width], fill=rim)
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=bulb if lit else back, outline=bulb, width=width)
    neck = r * 0.45
    draw.rectangle([cx - neck, cy + r * 0.75, cx + neck, cy + r * 1.35], fill=rim)
    draw.rectangle([cx - neck + width, cy + r * 0.85, cx + neck - width, cy + r * 1.25], fill=bulb)
    if lit:
        for dx, dy in ((-1.55, -1.0), (1.55, -1.0), (-1.9, 0.2), (1.9, 0.2)):
            x, y = cx + r * dx, cy + r * dy
            draw.line([x, y, x + r * 0.3 * (1 if dx > 0 else -1), y + r * 0.3 * (1 if dy > 0 else -1)],
                      fill=rim, width=width + 2)
            draw.line([x, y, x + r * 0.3 * (1 if dx > 0 else -1), y + r * 0.3 * (1 if dy > 0 else -1)],
                      fill=bulb, width=width)
    text = f"{state.percent}%" if state is not None else "--"
    font = images.load_font(int(room * 0.15))
    tx, ty = size / 2, room * 0.71
    # Dark ink on a light colour, light ink with a dark shadow on anything else.
    luminance = 0.299 * back[0] + 0.587 * back[1] + 0.114 * back[2]
    if luminance > 150:
        draw.text((tx, ty), text, fill=rim, font=font, anchor="mm")
    else:
        draw.text((tx + 1, ty + 1), text, fill=rim, font=font, anchor="mm")
        draw.text((tx, ty), text, fill=p.foreground, font=font, anchor="mm")
    left, right, top, bottom = size * 0.12, size * 0.88, room * 0.82, room * 0.9
    draw.rectangle([left - 1, top - 1, right + 1, bottom + 1], fill=rim)
    draw.rectangle([left, top, right, bottom], fill=p.track)
    if state is not None:
        draw.rectangle([left, top, left + (right - left) * state.brightness / 255, bottom],
                       fill=p.accent if lit else p.muted)
    return tile


def compact_count(value: int) -> str:
    """<summary>A count short enough for a key: 950, 12.3k, 1.2M.</summary>
    <param name="value">The count.</param>
    <returns>The text.</returns>"""
    if value < 1000:
        return str(value)
    if value < 1_000_000:
        text = f"{value / 1000:.1f}".rstrip("0").rstrip(".")
        return text + "k"
    text = f"{value / 1_000_000:.1f}".rstrip("0").rstrip(".")
    return text + "M"


def pihole_tile(reading: PiholeReading | None, size: int,
                background: tuple[int, int, int] | None = None, labelled: bool = False,
                look: looks.Look | None = None) -> Image.Image:
    """<summary>
    Pi-hole today: the share blocked large, with the queries and blocked
    counts under it, and the word paused while blocking is off.
    </summary>
    <param name="reading">The latest reading, or None when unknown or unreachable.</param>
    <param name="size">The tile size in pixels.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="labelled">True when a label band will go along the bottom,
    which squeezes everything into the space above it.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    The percentage is the figure worth a glance, so it gets the big type;
    the counts are the detail. While blocking is paused the percentage goes
    muted and the caption says so, with the minutes left when the pause
    has a timer, because a paused Pi-hole still reports today's share and
    the number alone would read as all well. No reading draws a quiet "no
    pi-hole", as the weather tile says it has none. The lamp in the corner
    is the controller's and goes on top of this.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The reading drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        room = size * (0.74 if labelled else 1.0)
        if reading is None:
            draw.text((size / 2, room * 0.5), "no pi-hole", fill=p.muted, font=images.load_font(int(size * 0.14)), anchor="mm")
            return tile
        percent = f"{reading.percent:.0f}%" if reading.percent >= 10 else f"{reading.percent:.1f}%"
        colour = p.foreground if reading.blocking else p.muted
        draw.text((size / 2, room * 0.3), percent, fill=colour, font=images.load_font(int(room * 0.3)), anchor="mm")
        if reading.blocking:
            caption = "blocked today"
        elif reading.timer:
            caption = f"paused {max(1, round(reading.timer / 60))} min"
        else:
            caption = "paused"
        draw.text((size / 2, room * 0.52), caption, fill=p.muted if reading.blocking else p.alert,
                  font=images.load_font(int(room * 0.11)), anchor="mm")
        counts = f"{compact_count(reading.queries)} asked, {compact_count(reading.blocked)} out"
        font = images.load_font(_fit_font_size(counts, size - 8, int(room * 0.13)))
        draw.text((size / 2, room * 0.74), counts, fill=p.muted, font=font, anchor="mm")
        return tile
    return looks.render(face, size, background, look)


def homeassistant_tile(reading: HomeAssistantReading | None, now: datetime, size: int,
                       background: tuple[int, int, int] | None = None, labelled: bool = False,
                       look: looks.Look | None = None) -> Image.Image:
    """<summary>
    One Home Assistant entity on a key: its name, its state large, and
    what kind of thing it is.
    </summary>
    <param name="reading">The latest reading, or None when unknown or unreachable.</param>
    <param name="now">The moment a timestamp entity is measured from, passed
    in rather than read here.</param>
    <param name="size">The tile size in pixels.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="labelled">True when a label band will go along the bottom,
    which squeezes everything into the space above it.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    The state is the figure worth a glance, so it gets the big type: a
    temperature with its unit, the word On, Off, Home, or for a timestamp
    the clock time it is coming at or how long ago it was. An off state is
    drawn muted so a dark room reads dark across the desk. No reading draws
    a quiet "no answer", as the other watched things say they have none.
    The lamp in the corner is the controller's and goes on top of this.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The reading drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        room = size * (0.74 if labelled else 1.0)
        if reading is None:
            draw.text((size / 2, room * 0.5), "no answer", fill=p.muted, font=images.load_font(int(size * 0.14)), anchor="mm")
            return tile
        name = reading.name
        draw.text((size / 2, room * 0.16), name, fill=p.muted,
                  font=images.load_font(_fit_font_size(name, size - 8, int(room * 0.13))), anchor="mm")
        state = reading.words(now)
        colour = p.muted if reading.on is False else p.foreground
        draw.text((size / 2, room * 0.5), state, fill=colour,
                  font=images.load_font(_fit_font_size(state, size - 8, int(room * 0.28))), anchor="mm")
        kind = reading.domain.replace("_", " ")
        draw.text((size / 2, room * 0.82), kind, fill=p.muted,
                  font=images.load_font(_fit_font_size(kind, size - 8, int(room * 0.11))), anchor="mm")
        return tile
    return looks.render(face, size, background, look)


def human_bytes(value: int) -> str:
    """<summary>
    A byte count the way DSM shows one: 3.4 TB, 512 GB, 900 MB.
    </summary>
    <param name="value">Bytes; anything negative reads as zero.</param>
    <returns>A number with at most one decimal and a unit.</returns>
    <remarks>Steps of 1024, labelled TB rather than TiB, because that is
    the figure DSM's own storage page shows and a key that disagreed with
    it would look wrong even when it was right.</remarks>
    """
    amount = float(max(0, value))
    units = ("B", "KB", "MB", "GB", "TB", "PB")
    index = 0
    while amount >= 1024 and index < len(units) - 1:
        amount /= 1024
        index += 1
    if index == 0:
        return f"{int(amount)} B"
    text = f"{amount:.1f}" if amount < 100 else f"{amount:.0f}"
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return f"{text} {units[index]}"


def uptime_text(seconds: int) -> str:
    """<summary>An uptime in the two largest units that apply: 3 d 4 h, 5 h 10 m, 12 m.</summary>
    <param name="seconds">Seconds since the box started.</param>"""
    seconds = max(0, int(seconds))
    days, rest = divmod(seconds, 86_400)
    hours, rest = divmod(rest, 3_600)
    minutes = rest // 60
    if days:
        return f"up {days} d {hours} h"
    if hours:
        return f"up {hours} h {minutes} m"
    return f"up {minutes} m"


# The empty part of a gauge, a shade lighter than the navy behind it.
GAUGE_TRACK = (60, 72, 86)


def _bar(draw: ImageDraw.ImageDraw, x0: float, y0: float, x1: float, y1: float, fraction: float | None,
         colour: tuple[int, int, int], track: tuple[int, int, int] | None = None) -> None:
    """<summary>A thin horizontal gauge: a muted track with a share of it filled.</summary>
    <param name="fraction">0 to 1 of the track to fill, or None for an empty track.</param>
    <param name="track">The track's colour, or None for the plain one.</param>"""
    draw.rounded_rectangle([x0, y0, x1, y1], radius=(y1 - y0) / 2, fill=track or GAUGE_TRACK)
    if fraction:
        width = max(0.0, min(1.0, fraction)) * (x1 - x0)
        if width >= (y1 - y0):
            draw.rounded_rectangle([x0, y0, x0 + width, y1], radius=(y1 - y0) / 2, fill=colour)


def synology_tile(reading: SynologyReading | None, size: int, show: str = "space", volume: str | None = None,
                  background: tuple[int, int, int] | None = None, labelled: bool = False,
                  look: looks.Look | None = None) -> Image.Image:
    """<summary>
    A Synology NAS on a key: free space with a gauge, the processor and
    memory loads, or the temperature and uptime, by the key's choice.
    </summary>
    <param name="reading">The latest reading, or None when unknown or unreachable.</param>
    <param name="size">The tile size in pixels.</param>
    <param name="show">"space", "load" or "system".</param>
    <param name="volume">For "space", one volume's DSM name, or None for all of them together.</param>
    <param name="background">RGB tuple behind everything, or None for the palette's own ground.</param>
    <param name="labelled">True when a label band will go along the bottom,
    which squeezes everything into the space above it.</param>
    <param name="look">The theme's look to draw in, or None for the plain drawing.</param>
    <returns>An upright tile, always.</returns>
    <remarks>
    Free space gets the big type because it is the figure the key exists
    for; the gauge under it fills with what is used and turns red past
    nine tenths, as does the caption, so a nearly full volume is seen
    across the room. No reading draws a quiet "no nas", as the weather
    tile says it has none, and a volume the box does not have says so by
    name. The lamp in the corner is the controller's and goes on top.
    </remarks>
    """
    def face(size: int, p: looks.Palette) -> Image.Image:
        """<summary>The reading drawn at one size in one palette.</summary>
        <param name="size">The size to draw at.</param>
        <param name="p">The colours.</param>
        <returns>An RGB tile.</returns>"""
        tile = images.solid(p.background, size)
        draw = ImageDraw.Draw(tile)
        room = size * (0.74 if labelled else 1.0)
        small = images.load_font(int(room * 0.11))
        if reading is None:
            draw.text((size / 2, room * 0.5), "no nas", fill=p.muted, font=images.load_font(int(size * 0.14)), anchor="mm")
            return tile
        if show == "load":
            for index, (name, value) in enumerate((("CPU", reading.cpu), ("RAM", reading.memory))):
                top = room * (0.14 + index * 0.42)
                figure = "?" if value is None else f"{value:.0f}%"
                colour = p.alert if value is not None and value >= 90 else p.foreground
                draw.text((8, top), name, fill=p.muted, font=small, anchor="lm")
                draw.text((size - 8, top), figure, fill=colour, font=images.load_font(int(room * 0.16)), anchor="rm")
                _bar(draw, 8, top + room * 0.12, size - 8, top + room * 0.19, None if value is None else value / 100, colour, p.track)
            return tile
        if show == "system":
            name = reading.model or "Synology"
            draw.text((size / 2, room * 0.14), name, fill=p.muted, font=images.load_font(_fit_font_size(name, size - 8, int(room * 0.12))), anchor="mm")
            if reading.temperature is None:
                draw.text((size / 2, room * 0.42), "no temp", fill=p.muted, font=images.load_font(int(room * 0.14)), anchor="mm")
            else:
                draw.text((size / 2, room * 0.42), f"{reading.temperature}\u00b0", fill=p.alert if reading.temperature_warn else p.foreground,
                          font=images.load_font(int(room * 0.3)), anchor="mm")
            if reading.uptime is not None:
                draw.text((size / 2, room * 0.68), uptime_text(reading.uptime), fill=p.muted, font=small, anchor="mm")
            if reading.disk_temp is not None:
                draw.text((size / 2, room * 0.84), f"disks {reading.disk_temp}\u00b0", fill=p.muted, font=small, anchor="mm")
            return tile
        space = reading.space(volume)
        if space is None:
            words = f"no {volume_label(volume)}" if volume else "no volumes"
            draw.text((size / 2, room * 0.5), words, fill=p.muted, font=images.load_font(_fit_font_size(words, size - 8, int(size * 0.14))), anchor="mm")
            return tile
        free, total = space
        used = 1 - free / total if total else 0.0
        colour = p.alert if used >= 0.9 else p.foreground
        big = human_bytes(free)
        draw.text((size / 2, room * 0.27), big, fill=colour, font=images.load_font(_fit_font_size(big, size - 8, int(room * 0.26))), anchor="mm")
        caption = f"free of {human_bytes(total)}"
        draw.text((size / 2, room * 0.5), caption, fill=p.alert if used >= 0.9 else p.muted,
                  font=images.load_font(_fit_font_size(caption, size - 8, int(room * 0.11))), anchor="mm")
        _bar(draw, 8, room * 0.62, size - 8, room * 0.69, used, colour, p.track)
        where = volume_label(volume) if volume else ("all volumes" if len(reading.volumes) > 1 else volume_label(reading.volumes[0].id))
        draw.text((size / 2, room * 0.84), where, fill=p.muted, font=images.load_font(_fit_font_size(where, size - 8, int(room * 0.11))), anchor="mm")
        return tile

    return looks.render(face, size, background, look)

def volume_label(name: str | None) -> str:
    """<summary>DSM's ``volume_1`` as the words its pages use: Volume 1.</summary>
    <param name="name">The volume's id, or None.</param>"""
    if not name:
        return ""
    return name.replace("_", " ").strip().capitalize()


def draw_icon(draw: ImageDraw.ImageDraw, icon: str, cx: float, cy: float, r: float,
              p: looks.Palette = looks.PLAIN) -> None:
    """<summary>
    Draw one weather glyph from a few flat shapes.
    </summary>
    <param name="draw">The handle to draw through, already bound to a tile.</param>
    <param name="icon">An icon name as <see cref="weather.describe"/> gives
    it. An unknown name draws a plain cloud rather than nothing.</param>
    <param name="cx">Centre across, in pixels.</param>
    <param name="cy">Centre down, in pixels.</param>
    <param name="r">Roughly the glyph's radius. Everything is drawn as a
    multiple of it, so the glyph scales with the key.</param>
    <param name="p">The colours, the plain ones unless a look is on.</param>
    <remarks>
    Shapes rather than characters so that no emoji or symbol font has to be
    installed, which is the difference between a tile that looks the same on
    both machines and one that shows a box on one of them.
    Draws in place and returns nothing. The glyph is not clipped to the tile,
    so a centre too near an edge spills over it.
    </remarks>
    """
    if icon == "sun":
        _sun(draw, cx, cy, r, p.sun)
    elif icon == "partly":
        _sun(draw, cx - r * 0.5, cy - r * 0.4, r * 0.7, p.sun)
        _cloud(draw, cx + r * 0.2, cy + r * 0.3, r * 0.9, p.cloud)
    elif icon == "cloud":
        _cloud(draw, cx, cy, r, p.cloud)
    elif icon == "fog":
        for i in range(3):
            y = cy - r * 0.6 + i * r * 0.6
            draw.line([cx - r, y, cx + r, y], fill=p.cloud, width=max(2, int(r * 0.18)))
    elif icon == "rain":
        _cloud(draw, cx, cy - r * 0.2, r, p.cloud)
        for i in range(3):
            x = cx - r * 0.6 + i * r * 0.6
            draw.line([x, cy + r * 0.5, x - r * 0.2, cy + r * 1.0], fill=p.rain, width=max(2, int(r * 0.15)))
    elif icon == "snow":
        _cloud(draw, cx, cy - r * 0.2, r, p.cloud)
        for i in range(3):
            x = cx - r * 0.6 + i * r * 0.6
            d = r * 0.14
            draw.ellipse([x - d, cy + r * 0.7 - d, x + d, cy + r * 0.7 + d], fill=p.snow)
    elif icon == "storm":
        _cloud(draw, cx, cy - r * 0.2, r, p.cloud)
        bolt = [(cx + r * 0.1, cy + r * 0.3), (cx - r * 0.3, cy + r * 0.9),
                (cx, cy + r * 0.8), (cx - r * 0.1, cy + r * 1.3),
                (cx + r * 0.4, cy + r * 0.6), (cx + r * 0.1, cy + r * 0.7)]
        draw.polygon(bolt, fill=p.bolt)
    else:
        _cloud(draw, cx, cy, r, p.cloud)


def _sun(draw: ImageDraw.ImageDraw, cx: float, cy: float, r: float, colour=SUN) -> None:
    """<summary>
    Draw a sun: eight rays around a filled centre.
    </summary>
    <param name="draw">Target to draw on.</param>
    <param name="cx">Centre x.</param>
    <param name="cy">Centre y.</param>
    <param name="r">Radius out to the tip of the rays, not to the core.</param>
    <param name="colour">Fill colour.</param>
    <remarks>
    ``r`` measures the rays, so the visible disc is a little over half that.
    Sizing a sun by the disc makes it come out much too big. Stroke width has
    a floor of 2 pixels because at key size the proportional width rounds
    down to something invisible.
    </remarks>
    """
    core = r * 0.55
    for i in range(8):
        import math
        angle = i * math.pi / 4
        x1, y1 = cx + math.cos(angle) * r * 0.75, cy + math.sin(angle) * r * 0.75
        x2, y2 = cx + math.cos(angle) * r, cy + math.sin(angle) * r
        draw.line([x1, y1, x2, y2], fill=colour, width=max(2, int(r * 0.14)))
    draw.ellipse([cx - core, cy - core, cx + core, cy + core], fill=colour)


def _cloud(draw: ImageDraw.ImageDraw, cx: float, cy: float, r: float, colour) -> None:
    """
    <summary>
    Draw a cloud glyph: three overlapping discs on a flat base.
    </summary>
    <param name="draw">The ImageDraw.</param>
    <param name="cx">Centre x.</param>
    <param name="cy">Centre y.</param>
    <param name="r">Radius of the whole cloud.</param>
    <param name="colour">Fill colour.</param>
    """
    draw.ellipse([cx - r, cy - r * 0.2, cx, cy + r * 0.5], fill=colour)
    draw.ellipse([cx - r * 0.5, cy - r * 0.6, cx + r * 0.5, cy + r * 0.5], fill=colour)
    draw.ellipse([cx, cy - r * 0.3, cx + r, cy + r * 0.5], fill=colour)
    draw.rectangle([cx - r * 0.5, cy + r * 0.1, cx + r * 0.5, cy + r * 0.5], fill=colour)


def strip_tile(tile: StripTile, now: datetime, observation: Observation | None,
               size: int, location_name: str, visible: tuple[int, int] | None = None,
               default_background: str | None = None, playing: NowPlaying | None = None,
               system: SystemReading | None = None, playing_art: Image.Image | None = None,
               look: looks.Look | None = None) -> Image.Image:
    """<summary>
    The still picture for one strip panel, whatever kind of tile it is
    configured as.
    </summary>
    <param name="tile">The strip tile's config.</param>
    <param name="now">The moment to show on a clock or date tile.</param>
    <param name="observation">The weather reading, or None.</param>
    <param name="size">The square the panel is sent, in pixels.</param>
    <param name="location_name">Passed through to the weather tile, which
    does not draw it.</param>
    <param name="visible">The window the panel actually shows, in pixels, or
    None to treat the whole square as visible.</param>
    <param name="default_background">The page or deck wide background colour.</param>
    <param name="playing">The media player reading for a now playing panel, or None.</param>
    <param name="system">The machine reading for a system panel, or None.</param>
    <param name="playing_art">The picture of what is playing, once fetched, or None.</param>
    <param name="look">The deck's theme look for the drawn kinds, or None.
    A picture or a now playing panel is left as it is.</param>
    <returns>An upright tile of ``size`` square, always.</returns>
    <remarks>
    The panel shows only a central window of ``visible`` pixels out of the
    ``size`` square it is sent, so text tiles are drawn to that window and
    centred, and pictures are fitted to it when the tile says so. Getting
    that wrong is what cuts the ends off a clock: the tile is drawn correctly
    and then loses its edges on the glass.
    A tile of an unknown kind, or an image tile with no picture set, gives a
    plain background rather than raising, so an unfinished config still
    draws.
    This is the still path. Ask <see cref="strip_frames"/> first, as the
    controller does.
    </remarks>
    """
    width, height = visible if visible else (size, size)
    width, height = min(width, size), min(height, size)
    inner = min(width, height)
    bg = strip_background(tile, default_background)
    if tile.kind == "clock":
        return centred(clock_tile(now, inner, bg, look), size, bg)
    if tile.kind == "date":
        return centred(date_tile(now, inner, bg, look), size, bg)
    if tile.kind == "weather":
        return centred(weather_tile(observation, inner, location_name, bg, look), size, bg)
    if tile.kind == "playing":
        return centred(playing_tile(playing, inner, bg, playing_art), size, bg)
    if tile.kind == "system":
        return centred(system_tile(system, inner, bg, look=look), size, bg)
    if tile.kind == "image" and tile.image is not None:
        if tile.fit:
            return centred(picture_box(tile.image, width, height, bg), size, bg)
        return picture_tile(tile.image, size, bg)
    return images.solid(bg, size)


def centred(content: Image.Image, size: int, background: tuple[int, int, int] = images.BACKGROUND) -> Image.Image:
    """<summary>
    Paste a smaller picture into the middle of a background square.
    </summary>
    <param name="content">The picture to centre. Anything larger than
    ``size`` overhangs and is cropped by the paste.</param>
    <param name="size">The side of the square to build, in pixels.</param>
    <param name="background">RGB tuple for the margin round the content.</param>
    <returns>A new square tile.</returns>
    <remarks>
    This is what turns a tile drawn at a strip panel's visible size into the
    full square the panel has to be sent. The margin is never shown on the
    glass, which is why it is filled with the tile's own background rather
    than left black.
    Pasted without a mask, so a picture carrying alpha loses it here. Compose
    before calling.
    </remarks>
    """
    tile = images.solid(background, size)
    tile.paste(content, ((size - content.width) // 2, (size - content.height) // 2))
    return tile


def picture_box(path: Path, width: int, height: int,
                background: tuple[int, int, int] = images.BACKGROUND) -> Image.Image:
    """<summary>
    A picture file scaled to fit a rectangle, aspect kept, centred on the
    background.
    </summary>
    <param name="path">The picture file.</param>
    <param name="width">The box width in pixels.</param>
    <param name="height">The box height in pixels.</param>
    <param name="background">RGB tuple to letterbox against.</param>
    <returns>A picture of exactly the box size, or the missing tile when the
    file cannot be read.</returns>
    <remarks>
    The rectangular counterpart of <see cref="picture_tile"/>, for a strip
    panel whose visible window is not square. The result still has to be
    centred in the full square the panel is sent, which
    <see cref="strip_tile"/> does; used on its own it gives a picture the
    deck cannot take.
    The missing tile comes back square at the smaller side, so it is not the
    box size. That only happens on an unreadable file, and it is centred
    afterwards like anything else.
    </remarks>
    """
    box = Image.new("RGB", (width, height), background)
    try:
        with Image.open(path) as source:
            picture = source.convert("RGBA")
    except animations.PICTURE_ERRORS:
        return missing_tile(path, min(width, height))
    picture.thumbnail((width, height), Image.Resampling.LANCZOS)
    box.paste(picture, ((width - picture.width) // 2, (height - picture.height) // 2), picture)
    return box


def frame_tile(size: int, inset: int, label: str = "") -> Image.Image:
    """<summary>
    A bright frame drawn ``inset`` pixels in from every edge, with the inset
    printed on it as a big number.
    </summary>
    <param name="size">The tile size in pixels.</param>
    <param name="inset">How far in from each edge to draw the frame.</param>
    <param name="label">Optional text under the number, to say which attempt
    this is.</param>
    <returns>An upright tile.</returns>
    <remarks>
    A calibration aid, not something a user ever sees on a normal page.
    Readable on a small panel where a ruler is not: if the whole frame shows,
    the panel displays at least size minus twice the inset in each direction;
    a missing side says which edge is cut.
    Send a few of these at different insets and the smallest whole frame
    gives the visible window, which is what
    <see cref="strip_tile"/> then wants passing as ``visible``.
    </remarks>
    """
    tile = images.solid((10, 14, 20), size)
    draw = ImageDraw.Draw(tile)
    draw.rectangle([inset, inset, size - 1 - inset, size - 1 - inset], outline=SUN, width=2)
    draw.text((size / 2, size * 0.42), str(inset), fill=images.FOREGROUND,
              font=images.load_font(int(size * 0.42)), anchor="mm")
    if label:
        draw.text((size / 2, size * 0.76), label, fill=MUTED, font=images.load_font(int(size * 0.16)), anchor="mm")
    return tile


def ruler_tile(size: int, label: str) -> Image.Image:
    """<summary>
    A measuring tile: ticks every 5 pixels, numbers every 10, for calibrating
    what a panel actually shows.
    </summary>
    <param name="size">The tile size in pixels.</param>
    <param name="label">Text across the middle, to say which panel this is.</param>
    <returns>An upright tile.</returns>
    <remarks>
    Read the smallest and largest number visible along the top edge and down
    the left edge to learn how much of the picture the panel really shows.
    Ticks are drawn on all four edges so the same tile measures every side,
    and the centre lines show whether the window is centred or offset.
    The numbers are drawn at 7 pixels, which is at the limit of what these
    panels resolve. Every fourth number is picked out in a different colour
    so it can be counted rather than read when a photograph is not sharp
    enough.
    A calibration aid. It is not on any normal page.
    </remarks>
    """
    tile = images.solid((10, 14, 20), size)
    draw = ImageDraw.Draw(tile)
    small = images.load_font(7)
    for x in range(0, size, 5):
        long = x % 10 == 0
        draw.line([x, 0, x, 6 if long else 3], fill=CLOUD)
        draw.line([x, size - 1, x, size - (7 if long else 4)], fill=CLOUD)
        if long:
            draw.text((x + 1, 7), str(x), fill=SUN if x % 20 == 0 else MUTED, font=small)
    for y in range(0, size, 5):
        long = y % 10 == 0
        draw.line([0, y, 6 if long else 3, y], fill=CLOUD)
        draw.line([size - 1, y, size - (7 if long else 4), y], fill=CLOUD)
        if long:
            draw.text((8, y - 3), str(y), fill=SUN if y % 20 == 0 else MUTED, font=small)
    draw.rectangle([0, 0, size - 1, size - 1], outline=RAIN)
    draw.line([size // 2, 0, size // 2, size], fill=(80, 90, 100))
    draw.line([0, size // 2, size, size // 2], fill=(80, 90, 100))
    draw.text((size / 2, size / 2), label, fill=images.FOREGROUND, font=images.load_font(int(size * 0.2)), anchor="mm")
    return tile


def grid_span(size: int, pitch: tuple[int, int] | None) -> tuple[int, int, int, int]:
    """<summary>
    The size of the whole key grid when one picture is laid across it, and
    the pitch used to work that out.
    </summary>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="pitch">(across, down) centre to centre in key pixels, or None
    to treat the keys as touching.</param>
    <returns>(width, height, pitch_x, pitch_y) in the same pixels as ``size``.</returns>
    <remarks>
    The pitch is given back along with the size because every caller needs it
    straight afterwards to work out where a key sits, and this is where the
    None case is resolved. Working it out again at the call site is how the
    two drift apart.
    The grid is the LCD keys only, and its shape comes from the layout
    module rather than from anything here.
    </remarks>
    """
    from . import layout
    pitch_x, pitch_y = pitch if pitch else (size, size)
    return (layout.LCD_COLUMNS - 1) * pitch_x + size, (layout.ROWS - 1) * pitch_y + size, pitch_x, pitch_y


@lru_cache(maxsize=8)
def _wallpaper_canvas(path: str, mtime: float, size: int, pitch: tuple[int, int] | None) -> Image.Image | None:
    """<summary>
    The wallpaper scaled to cover the whole key grid, centred, with the
    aspect ratio kept. None when the file cannot be read.
    </summary>
    <param name="path">The picture file, as a string because a cache key has
    to be hashable and comparable.</param>
    <param name="mtime">The file's modification time. Not used in the body at
    all: it is here purely so that editing the picture changes the cache key
    and the wallpaper is read again. Removing it would leave an edited
    wallpaper showing the old version until the daemon restarts.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="pitch">Key centre to centre spacing, or None for touching
    keys.</param>
    <returns>The cropped canvas, or None.</returns>
    <remarks>
    Cover rather than fit: the picture is scaled until it fills both
    directions and the overflow is cropped off evenly, so there are never
    bars down the side of the deck. A picture of a very different shape from
    the grid therefore loses a lot of itself.
    Cached for eight canvases, which covers a few pages each with its own
    wallpaper. The canvas is held whole and sliced per key by
    <see cref="wallpaper_slice"/>, because slicing is cheap and rescaling is
    not.
    </remarks>
    """
    width, height, _, _ = grid_span(size, pitch)
    try:
        with Image.open(path) as source:
            picture = source.convert("RGB")
    except animations.PICTURE_ERRORS:
        return None
    scale = max(width / picture.width, height / picture.height)
    scaled = picture.resize((max(1, round(picture.width * scale)), max(1, round(picture.height * scale))),
                            Image.Resampling.LANCZOS)
    left = (scaled.width - width) // 2
    top = (scaled.height - height) // 2
    return scaled.crop((left, top, left + width, top + height))


def wallpaper_slice(path: Path, size: int, pitch: tuple[int, int] | None,
                    row: int, column: int) -> Image.Image | None:
    """<summary>
    One key's square window onto the page's wallpaper.
    </summary>
    <param name="path">The wallpaper file.</param>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="pitch">Key centre to centre spacing in the same pixels, or
    None to treat the keys as touching.</param>
    <param name="row">The key's row, counting from 0 at the top.</param>
    <param name="column">The key's column, counting from 0 at the left.</param>
    <returns>The slice, or None when the picture cannot be read, in which case
    the key draws as if there were no wallpaper.</returns>
    <remarks>
    The picture is scaled to cover the whole key grid at the given pitch and
    this key's ``size`` square is cut out of it at its position, so the slices
    on neighbouring keys line up through the gaps the way the calibration
    pattern does. Cached per picture, size and pitch until the file changes.
    The pitch has to be the deck's real one for that to work. Too small and
    the picture steps inwards at every gap, too large and it steps outwards,
    which is exactly what <see cref="grid_pattern"/> is for measuring.
    Row and column are the grid position, not a device key number. Converting
    between them is the layout module's job.
    </remarks>
    """
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return None
    canvas = _wallpaper_canvas(str(path), mtime, size, pitch)
    if canvas is None:
        return None
    _, _, pitch_x, pitch_y = grid_span(size, pitch)
    left, top = column * pitch_x, row * pitch_y
    return canvas.crop((left, top, left + size, top + size))


def grid_canvas(size: int, pitch_x: int, pitch_y: int) -> Image.Image:
    """<summary>
    One picture spanning the whole key grid at a given pitch, carrying shapes
    that only line up when the pitch is right.
    </summary>
    <param name="size">The key image size in pixels, 95 on the XF-CN001.</param>
    <param name="pitch_x">Centre to centre distance across, in the same pixels.</param>
    <param name="pitch_y">Centre to centre distance down.</param>
    <returns>One picture the size of the whole grid, not a tile.</returns>
    <remarks>
    The canvas is as wide as the five key columns at ``pitch_x`` and as tall as
    the three rows at ``pitch_y``, each key being ``size`` square. It carries
    shapes that only look right when seen through correctly spaced windows:
    both diagonals, a circle round the middle, and lines through the centre.
    When the pitch matches the deck, every line runs straight across the gaps
    between keys; when it is too small the lines step inwards at each gap,
    too large and they step outwards.
    Far too big to send anywhere. It is cut up by
    <see cref="grid_pattern"/>, which is what the deck is actually given.
    </remarks>
    """
    from . import layout
    width = (layout.LCD_COLUMNS - 1) * pitch_x + size
    height = (layout.ROWS - 1) * pitch_y + size
    canvas = Image.new("RGB", (width, height), (10, 14, 20))
    draw = ImageDraw.Draw(canvas)
    thick = max(3, size // 16)
    draw.line([0, 0, width - 1, height - 1], fill=SUN, width=thick)
    draw.line([0, height - 1, width - 1, 0], fill=SUN, width=thick)
    draw.line([width // 2, 0, width // 2, height - 1], fill=CLOUD, width=max(1, thick // 2))
    draw.line([0, height // 2, width - 1, height // 2], fill=CLOUD, width=max(1, thick // 2))
    radius = min(width, height) * 0.42
    cx, cy = width / 2, height / 2
    draw.ellipse([cx - radius, cy - radius, cx + radius, cy + radius], outline=RAIN, width=thick)
    draw.rectangle([0, 0, width - 1, height - 1], outline=MUTED, width=max(1, thick // 2))
    return canvas


def grid_pattern(size: int, pitch_x: int, pitch_y: int) -> dict[tuple[int, int], Image.Image]:
    """<summary>
    The calibration canvas cut into one tile per key, keyed by (row, column).
    </summary>
    <param name="size">The key image size in pixels, from the device spec.</param>
    <param name="pitch_x">Centre to centre distance across, in the same
    pixels.</param>
    <param name="pitch_y">Centre to centre distance down.</param>
    <returns>One tile per key position, every one of them ``size`` square.</returns>
    <remarks>
    Each tile is the window the key would show if the picture were laid
    across the deck at that pitch. The middle key also carries the pitch it
    was drawn at, so a photograph of the deck says what was tried and a run
    of photographs can be compared afterwards.
    Only the LCD keys are covered. The positions come from the layout module,
    so a deck with a different grid is handled there and not here.
    </remarks>
    """
    from . import layout
    canvas = grid_canvas(size, pitch_x, pitch_y)
    tiles: dict[tuple[int, int], Image.Image] = {}
    for row in range(layout.ROWS):
        for column in range(layout.LCD_COLUMNS):
            left, top = column * pitch_x, row * pitch_y
            tiles[(row, column)] = canvas.crop((left, top, left + size, top + size))
    middle = (layout.ROWS // 2, layout.LCD_COLUMNS // 2)
    draw = ImageDraw.Draw(tiles[middle])
    draw.text((size / 2, size * 0.86), f"{pitch_x} x {pitch_y}", fill=images.FOREGROUND,
              font=images.load_font(int(size * 0.16)), anchor="mm")
    return tiles


def strip_signature(tile: StripTile, now: datetime, observation: Observation | None,
                    playing: NowPlaying | None = None, system: SystemReading | None = None,
                    playing_art_ready: bool = False, theme: str | None = None) -> tuple:
    """<summary>
    A value that changes whenever the panel's picture would change, and not
    otherwise.
    </summary>
    <param name="tile">The strip tile's config.</param>
    <param name="now">The moment the tile would be drawn at.</param>
    <param name="observation">The weather reading, or None.</param>
    <param name="playing">The media player reading, or None.</param>
    <param name="system">The machine reading, or None.</param>
    <param name="playing_art_ready">Whether the picture of what is playing
    has arrived, so the panel is drawn again when it does.</param>
    <param name="theme">The deck's theme slug, so a change of look redraws
    the drawn kinds.</param>
    <returns>A hashable tuple to compare against the last one.</returns>
    <remarks>
    This is what stops the deck being sent the same picture several times a
    second. Compare the signature with the one from the last pass and send
    only when it differs.
    The clock is cut to the minute and the date to the day on purpose, so a
    clock panel is redrawn once a minute rather than on every loop. Anything
    finer here would send an image per pass for no visible difference.
    A kind added to the strip tiles must be added here as well. Left out, it
    falls into the last case, which keys on the picture and the animation
    and so never changes: the panel would draw once and then freeze.
    </remarks>
    """
    if tile.kind == "clock":
        return ("clock", now.strftime("%H:%M"), tile.background, theme)
    if tile.kind == "date":
        return ("date", now.strftime("%Y-%m-%d"), tile.background, theme)
    if tile.kind == "weather":
        return ("weather", observation, tile.background, theme)
    if tile.kind == "playing":
        return ("playing", playing, tile.background, playing_art_ready)
    if tile.kind == "system":
        return ("system", system, tile.background, theme)
    return (tile.kind, str(tile.image), tile.fit, tile.animation, tile.background)
