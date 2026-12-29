<div align="center">

# NotchNux

### A notch and dashboard for GNOME Shell

A small pill sits at the top of your screen and shows the date, time and battery. Point at it and it opens into a dashboard with your tasks, a focus timer, notes, music, calendar, weather, notifications, system controls and a file shelf.

![The closed pill while a song plays](assets/screenshots/pill-collapsed.png)

[![License: MIT](https://img.shields.io/badge/License-MIT-7aa2ff.svg)](LICENSE)
![GNOME Shell 50 and 51](https://img.shields.io/badge/GNOME%20Shell-50%20%7C%2051-4a90d9.svg)
![Wayland](https://img.shields.io/badge/Wayland-supported-32b76c.svg)

</div>

## What it does

NotchNux adds a pill to the middle of the top edge. Turn on *Hide top panel* in Preferences to remove the GNOME top bar.

The closed pill shows the date, time and battery, and a dot while an app uses the microphone or camera. While a focus timer runs, the pill shows the countdown. While a song plays, it shows the cover and moving bars.

A new notification turns the pill into a banner with its action buttons. An incoming phone call turns it into a card with Decline and Answer.

![Home tab](assets/screenshots/home.png)

## Features

| Feature | What it does |
|---|---|
| Home | Shows your next event, the weather, your top tasks, the focus timer and the current song. |
| Tasks | Press Enter to add a task. Start it with `!` to star it, and click it to edit it. The Done view lists what you finished. |
| Focus | Runs a 15, 25 or 50 minute timer with short and long breaks. It can turn on Do Not Disturb while it runs. It also has a stopwatch with laps. |
| Notes | Saves plain text as you type. |
| Music | Controls any MPRIS player, such as Spotify or a browser. It has a seek bar, shuffle, repeat, volume and timed lyrics from lrclib.net. |
| Weather | Shows current conditions, humidity, wind, sunrise, sunset and the next hours. It finds your location, or you can set one. |
| Calendar | Shows a month grid beside the chosen day's events from GNOME Online Accounts. A dot marks each day with events. |
| Alerts | Lists your notifications. |
| Shelf | Holds files you drop, pick or paste, so you can copy, open or send them. The Clipboard view keeps the last 20 copied texts once you turn it on. |
| Tray | Has switches for Wi-Fi, Bluetooth, hotspot, airplane mode, Silence and Night Light, sliders for volume and brightness, device batteries, and CPU, memory, disk and network use. |
| Phone calls | Shows the caller with Decline and Answer buttons. See [Phone calls](#phone-calls) for what your phone needs. |
| Devices | Lists connected accessories and their batteries. |
| Apps | Shows how long each app had the focus today, over 7 days or over 30 days. It is off by default. |
| AI | Shows how much of your Claude and Codex plan limits you have used and when they reset. It alerts you at 80% and 95%. It is off by default. |
| Studio | Shows your webcam and records video or audio. |
| Wallpaper | Lets you scroll through a folder of wallpapers. It can also change the wallpaper on a timer. |
| Island alerts | Shows volume, brightness, charging, low battery, headphones and events that start in 5 minutes. |

The header holds Home and one to eight shortcuts. The grid button opens everything else. Hold a tile in the grid to choose your shortcuts.

## Screenshots

The names, events and devices in these pictures are sample data.

### Pill, notification and call

![Focus countdown in the closed pill](assets/screenshots/pill-focus.png)
![Notification banner with Reply and Mark as read](assets/screenshots/notification.png)
![Incoming call card](assets/screenshots/call.png)

### Music and lyrics

![Music tab](assets/screenshots/music.png)
![Lyrics beside the player](assets/screenshots/lyrics.png)

### Tasks

![Tasks tab](assets/screenshots/tasks.png)

### Focus

![Focus tab](assets/screenshots/focus.png)

### Notes

![Notes tab](assets/screenshots/notes.png)

### Calendar

![Calendar tab](assets/screenshots/calendar.png)

### Weather

![Weather tab](assets/screenshots/weather.png)

### Tray

![Tray tab](assets/screenshots/tray.png)

### Alerts

![Alerts tab](assets/screenshots/alerts.png)

### Shelf

![Shelf tab](assets/screenshots/shelf.png)

### Apps and devices

![Apps tab](assets/screenshots/apps.png)
![Devices tab](assets/screenshots/devices.png)

### Studio

![Studio tab](assets/screenshots/studio.png)

### Grid

![Grid with every tab and switch](assets/screenshots/grid.png)

### Preferences

![Preferences window](assets/screenshots/preferences.png)

## Installation

You need:

- GNOME Shell 50 or 51 on Wayland
- the `gnome-extensions` command
- GStreamer 1.0 plugins, only for the Studio tab

On Fedora:

```bash
sudo dnf install gnome-shell-extensions gstreamer1-plugins-good gstreamer1-plugins-bad-free
```

On Ubuntu or Debian:

```bash
sudo apt install gnome-shell-extensions gstreamer1.0-plugins-good gstreamer1.0-plugins-bad
```

Then install NotchNux:

```bash
git clone https://github.com/Adityasah2004/NotchNux.git
cd NotchNux
./install.sh
```

Log out and log back in so GNOME Shell loads it. The installer turns the extension on. If the pill doesn't appear, run:

```bash
gnome-extensions enable notchnux@adityasah.programs
```

### Try it in a separate window

This starts a second GNOME Shell in a window:

```bash
dbus-run-session -- gnome-shell --devkit --wayland
```

## Usage

- Point at the pill or click it to open the dashboard. Click outside to close it.
- Middle-click the pill to play or pause.
- Right-click the pill for a menu. Right-click an alert to dismiss it.
- Click an icon in the header to change tabs, or scroll over the header.
- Click a Tasks or Notes field to type in it. Press `Esc` to give the keyboard back to your window.

To open Preferences, click ⋯ in the dashboard and choose *NotchNux Settings…*, or run:

```bash
gnome-extensions prefs notchnux@adityasah.programs
```

You can change the accent colour, glass, tab order, features, opening time and hover delay there. Changes apply at once.

### Phone calls

To answer and decline calls, pair your phone with the computer over Bluetooth. The call audio stays on the phone. The card then shows the call time and a Hang up button.

With only [GSConnect](https://github.com/GSConnect/gnome-shell-extension-gsconnect), Decline silences the ringer and Answer is not available.

### Sending files to your phone

The Shelf sends files through [GSConnect](https://github.com/GSConnect/gnome-shell-extension-gsconnect). Install GSConnect and pair your phone first. Pasting a copied file into the Shelf needs `wl-clipboard`.

## Your data

NotchNux keeps its data in these files on your computer. Only your user account can read them.

| Path | Contents |
|---|---|
| `~/.config/notchnux/config.json` | Accent colour, tabs and features |
| `~/.config/notchnux/settings.json` | Weather location and the last forecast |
| `~/.local/share/notchnux/tasks.json` | Your tasks |
| `~/.local/share/notchnux/notes.md` | Your notes |
| `~/.local/share/notchnux/focus.json` | Focus timer state and today's sessions |
| `~/.local/share/notchnux/app-usage.json` | Seconds per app per day for 30 days, only while App usage is on |
| `~/.local/share/notchnux/shelf/` | Files on the Shelf, cleared once per login |
| `~/.cache/notchnux/` | Album art and wallpaper thumbnails |

NotchNux connects to the internet only for these:

- weather from Open-Meteo, and place names from OpenStreetMap Nominatim
- lyrics from LRCLIB
- album art from the address your music player gives
- your plan limits from Anthropic and OpenAI, only while AI usage is on

AI usage reads the sign-ins that Claude Code and Codex keep in `~/.claude/` and `~/.codex/`. It sends each one only to its own service and never stores or logs it.

## Troubleshooting

- **The pill doesn't appear.** Log out and back in, then run `gnome-extensions info notchnux@adityasah.programs` to check that it is on.
- **Studio shows no webcam.** Install the GStreamer plugins listed above.
- **The Clipboard view is empty.** Press *Turn on* in the Shelf's Clipboard view. It skips passwords and saves only pinned texts to disk.
- **Something else is wrong.** Read the log while you repeat the problem:

  ```bash
  journalctl -f -o cat /usr/bin/gnome-shell
  ```

  NotchNux logs each error once. Start GNOME Shell with `NOTCHNUX_DEBUG=1` in its environment for more detail.

## Contributing

Report bugs and ideas in the [issues](https://github.com/Adityasah2004/NotchNux/issues). Include your distribution and GNOME version.

To send a change:

1. Fork the repository and create a branch.
2. Test your change in a separate GNOME Shell window.
3. Open a pull request that says what you changed and why.

Run `./pack.sh` to build the zip for [extensions.gnome.org](https://extensions.gnome.org/upload/). It writes the file to `dist/`.

See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

## License

[MIT](LICENSE). © 2026 Aditya Sah.
