# Reference

[Back to the README](../README.md)

## Commands

| Command | What it does |
| --- | --- |
| `run` | drive the deck from the config file. `--config PATH` to use another file, `--seconds N` to stop after a while, `--stop-official` or `--keep-official` to skip the question about the official app |
| `gui` | open the configuration page in a window; `--browser` opens it in the normal browser instead |
| `init-config` | write the default config if it does not exist |
| `config-path` | print where the config file lives |
| `geocode "Town"` | look up coordinates for `[weather]` |
| `devices` | list known decks that are plugged in |
| `layout` | print the key grid shown below |
| `probe` | numbered tiles on every key, then print key events for 30 seconds |
| `listen 60` | print key events for a minute |
| `show ROW COL FILE` | put a picture on one key, for example `show 0 4 pic.png` for the top right key |
| `brightness 60` | set brightness, 0 to 100 |
| `calibrate-strip` | framed test tiles on the strip panels to measure their visible area; `--insets 6,7,9` picks the frame distances |
| `calibrate-grid --pitch 142,160` | one picture cut across all fifteen keys at that key pitch (centre to centre, across and down, in key pixels), to measure the gaps between keys: the lines run straight through the gaps when the pitch is right. Record the answer as `key_pitch_x` and `key_pitch_y` in `[deck]`. Measured at 142 by 158 on the XF-CN001. Stop the daemon first |
| `clear` | blank every key |

## What the deck looks like to the software

```
13  10   7   4   1  |  16
14  11   8   5   2  |  17
15  12   9   6   3  |  18
```

The firmware numbers keys down each column starting from the right. The right
hand column is a display only strip, three screens with no button under them.
The three physical side buttons beside that strip send nothing at all. The
`deckplate.layout` module hides all of this: everything else speaks in rows
and columns from the top left.

## The local API

While `run` is going it serves a small API on `http://127.0.0.1:8765/`. This
is the channel the configuration page will use, and it is handy on its own:

| Route | What it does |
| --- | --- |
| `GET /api/state` | JSON: current page, page names, keys on the page, brightness, asleep, device, weather, the key grid |
| `GET /api/tiles/ROW/COL.jpg` | the tile as shown on that panel, upright, column 5 being the strip |
| `GET /api/config` | the config file text |
| `PUT /api/config` | replace the config file; it is validated first and applied at once |
| `GET /api/document`, `PUT /api/document` | the config as JSON, the form the page edits |
| `GET /api/images`, `GET /api/images/NAME`, `POST /api/images`, `DELETE /api/images/NAME` | the pictures folder next to the config: list with what uses each, fetch, upload with the file as the body and its name in `X-Filename`, delete when unused |
| `GET /api/geocode?name=Town` | coordinates for a place name |
| `GET /api/events` | server sent events: key presses, page changes, tile updates, brightness, sleep |
| `POST /api/page` | `{"page": "Name"}` or `next` or `previous` |
| `POST /api/brightness` | `{"value": 60}` or `{"delta": -10}` |
| `POST /api/press` | `{"row": 0, "column": 0}` acts as if that key was pressed. An optional `"gesture"` of `"press"`, `"long"` or `"double"` picks which of the key's three actions to run |
| `POST /api/wake`, `POST /api/sleep` | wake a sleeping deck, or put it to sleep |

POST bodies must be `application/json` and the config PUT must be
`application/toml`. That is deliberate: browsers refuse to send those types
to another origin without a preflight, which this server never grants, so a
website open in your browser cannot drive the deck. The `Origin` and `Host`
headers are checked for the same reason.

`[server]` in the config sets `enabled`, `bind` and `port`. It listens on
this machine only unless `bind` is changed, and then a `token` is required
on every request (header `X-Token` or `?token=`). Changing `[server]` needs a
restart; everything else reloads live.

## Protocol in one paragraph

USB HID, vendor interface with usage page 0xFFA0. Output reports are 1024
bytes plus a zero report id and start with the text CRT: `DIS` to init,
`LIG` for brightness, `CLE` to clear, `HAN` to sleep, `BAT` plus a 16 bit
length and key number to start an image, then the JPEG in 1024 byte chunks,
then `STP` to commit. Images are 95 by 95 JPEG, rotated 90 degrees clockwise
and mirrored on both axes before sending. Input reports are 512 bytes starting
with the text ACK; byte 9 is the key number from 1 and byte 10 is 1 for press
or 0 for release. The older CN001 revision of the same deck (USB 5548:6670)
uses 512 byte packets and 85 pixel images and is defined alongside.

## The safety gates

Read [hardware-safety.md](hardware-safety.md) before touching a deck.

The daemon only ever sends seven commands: init, keep alive, brightness,
clear, key image, commit and sleep. The deck understands others, including
a whole screen picture and a mode change, and on 10 September 2026 an
experiment with those left a deck unable to start its USB interface. Two
gates enforce the rule: the protocol module refuses to build any other
command unless the caller passes `experimental=True`, and the device layer
inspects every packet before it is written and refuses any other command
unless the deck was opened with `allow_experimental=True`. The daemon never
sets either. Only a deliberate test script should, and never against a
deck you cannot afford to lose.

Credits: the protocol was worked out by the community around the mirajazz
library and the OpenDeck akp153 plugin, and confirmed here on real hardware.
