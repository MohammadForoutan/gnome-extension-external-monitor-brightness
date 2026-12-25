# External Monitor Brightness

A GNOME Shell extension that adds DDC/CI brightness controls for external
monitors to Quick Settings, directly below GNOME's built-in brightness slider.

- **Quick Settings row** – a brightness slider with a chevron submenu, in the
  same style as GNOME's audio-output switcher and native brightness menu.
- **Per-monitor submenu** – lists each detected external monitor by model name
  with its own 0–100% slider.
- **Selection** – the main slider controls the selected monitor. Click a
  monitor's name row with more than one controllable monitor to select it.
- **Sync mode** – with two or more controllable monitors, turn on
  *Adjust all monitors together* to move every monitor in sync.
- **Helpful errors** – shows what to fix inside the submenu when `ddcutil`,
  I²C permissions, or DDC/CI support are missing.
- **Non-blocking** – all `ddcutil` calls run asynchronously through
  `Gio.Subprocess`; brightness writes are debounced for 250 ms.

## Requirements

- GNOME Shell 45 or newer
- [`ddcutil`](https://www.ddcutil.com/)
- The `i2c-dev` kernel module
- Read/write access to `/dev/i2c-*` for your user (normally via the `i2c`
  group)
- A monitor with DDC/CI enabled in its on-screen menu

## Setup

### 1. Install `ddcutil`

```sh
# Fedora
sudo dnf install ddcutil

# Debian / Ubuntu
sudo apt install ddcutil

# Arch Linux
sudo pacman -S ddcutil

# openSUSE
sudo zypper install ddcutil
```

### 2. Load the `i2c-dev` module

```sh
sudo modprobe i2c-dev
```

Load it at boot by creating:

```sh
echo i2c-dev | sudo tee /etc/modules-load.d/i2c-dev.conf
```

### 3. Allow your user to access the I²C buses

```sh
sudo groupadd --system i2c 2>/dev/null || true
sudo usermod -aG i2c "$USER"
```

Log out and log back in (a full logout or reboot, not just a Shell restart) so
the new group membership takes effect. Verify with:

```sh
groups
ls -l /dev/i2c-*
```

The I²C device nodes should be group-owned by `i2c` and writable by that group.
If they are not, add a udev rule such as:

```sh
echo 'KERNEL=="i2c-[0-9]*", GROUP="i2c", MODE="0660"' |
    sudo tee /etc/udev/rules.d/60-i2c-permissions.rules
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=i2c-dev
```

Then log out and back in again.

### 4. Verify that `ddcutil` works

With your monitor turned on and connected:

```sh
ddcutil detect
ddcutil getvcp 10
```

`ddcutil detect` should list at least one `Display` with a valid DDC/CI
monitor. If it only lists a laptop panel or reports `No displays found`, see
[Troubleshooting](#troubleshooting). The extension skips invalid displays such
as internal laptop panels automatically.

### 5. Install the extension

From this project directory, copy the files into your per-user extensions
folder. The folder name must match the `uuid` in `metadata.json`:

```sh
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/external-monitor-brightness@mohammadforoutan.github.io"
mkdir -p "$EXT_DIR"
cp metadata.json extension.js stylesheet.css "$EXT_DIR/"
```

If you change the `uuid` in `metadata.json`, use the same value for the folder
name and the commands below.

### 6. Enable the extension

Restart GNOME Shell so it discovers the new extension:

- **Wayland:** log out and log back in.
- **X11:** press `Alt`+`F2`, type `r`, and press `Enter`.

Then enable it:

```sh
gnome-extensions enable external-monitor-brightness@mohammadforoutan.github.io
```

You can also use the Extensions or Extension Manager app. Check the state with:

```sh
gnome-extensions info external-monitor-brightness@mohammadforoutan.github.io
```

Open Quick Settings from the top-right system menu. The external-monitor
brightness row appears directly below GNOME's built-in brightness slider.

## Usage

- Drag the **main slider** in Quick Settings to change the selected monitor
  (or all monitors when sync mode is on). The brightness is written to the
  monitor after a 250 ms pause in dragging.
- Click the **chevron** at the right of the row to open the submenu. Each
  detected monitor appears with its brightness percentage and its own slider.
- Click a **monitor name row** to make it the target of the main slider.
- With two or more controllable monitors, use **Adjust all monitors together**
  to sync them. Turning it on copies the selected monitor's brightness to the
  other monitors; changing any slider then updates every controllable monitor.
- If detection or reading fails, the submenu shows the reason and, for
  detection errors, a **Retry** button.

## Troubleshooting

### "ddcutil is not installed"

Install `ddcutil` with your distribution's package manager (see above). The
extension looks for `ddcutil` on GNOME Shell's `PATH`; after installing it,
click **Retry** in the submenu.

### "No permission to access the I²C bus"

Make sure `i2c-dev` is loaded, your user is in the `i2c` group, and you have
logged out and back in since running `usermod`. Check `groups` and
`ls -l /dev/i2c-*`. Also make sure no other tool (for example another
brightness utility) has an I²C bus locked.

### "No DDC/CI monitors found"

- Turn the monitor on and wake it from sleep.
- Enable **DDC/CI** in the monitor's on-screen display menu. Some monitors bury
  this under *Advanced*, *System*, or *OSD* settings.
- Disable any "auto brightness", "dynamic contrast", or "eco" mode that may
  interfere with DDC/CI.
- Run `ddcutil detect` in a terminal to see what is detected. Laptop internal
  panels are listed as `Invalid display` and are intentionally ignored.
- If a monitor is connected through a dock, KVM, or adapter that does not pass
  DDC/CI through, try connecting it directly.

### "Could not detect external monitors"

Run `ddcutil detect` in a terminal and inspect its output. Then click
**Retry** in the submenu.

### "Brightness control is not supported" / "Could not read brightness"

This monitor did not return VCP feature `0x10` (brightness), or DDC/CI
communication failed. Check that DDC/CI is enabled and the monitor is awake.
Some monitors only support a limited brightness range; the slider scales
0–100% to the `max value` reported by `ddcutil getvcp 10`.

### Two monitors have the same model name

Duplicate model names are shown with their display connector (for example
`LS32A600N (card1-DP-1)`) so they can be told apart.

## Files

- `metadata.json` – extension UUID, name, description, and supported Shell
  versions.
- `extension.js` – Quick Settings item, DDC/CI backend, and lifecycle cleanup.
- `stylesheet.css` – minimal styling for status text and spacing, using native
  Quick Settings/popup-menu classes.
- `README.md` – setup and usage instructions.
