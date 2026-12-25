import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickSlider} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const DDCUTIL_PROGRAM = 'ddcutil';
const BRIGHTNESS_VCP = '10';
const SET_DEBOUNCE_MS = 250;
const QUICK_SETTINGS_COLUMNS = 2;
const PLACEMENT_RETRY_MS = 100;
const PLACEMENT_MAX_ATTEMPTS = 150;

const MENU_ICON = 'video-display-symbolic';
const MENU_TITLE = 'External Monitors';

// St.BoxLayout gained an "orientation" property and lost "vertical" in GNOME 51.
const BOX_LAYOUT_HAS_ORIENTATION = Boolean(
    GObject.Object.find_property.call(St.BoxLayout, 'orientation'));

class DdcError extends Error {
    constructor(kind, message = '') {
        super(message);
        this.name = 'DdcError';
        this.kind = kind;
    }
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function toDdcError(error, fallbackKind = 'command-failed') {
    if (error instanceof DdcError)
        return error;
    return new DdcError(fallbackKind, error?.message ?? String(error ?? ''));
}

function isCancelledError(error) {
    return error?.kind === 'cancelled' ||
        (error instanceof GLib.Error &&
            error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

function firstNonEmptyLine(text) {
    return String(text ?? '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line.length > 0) ?? '';
}

function isPermissionError(text) {
    return /EACCES|permission denied|not readable and writable|i2c_permissions/i.test(text);
}

function looksLikeUnsupportedVcp(text) {
    return /unsupported|not supported|invalid vcp/i.test(text) &&
        /(?:vcp|0x10|brightness)/i.test(text);
}

/**
 * Runs ddcutil without blocking the Shell: launching is non-blocking and all
 * output is collected through communicate_utf8_async().
 *
 * @param {string[]} args arguments passed after the executable
 * @param {?Gio.Cancellable} cancellable cancels an in-flight command
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string}>}
 */
function runDdcutil(args, cancellable) {
    return new Promise((resolve, reject) => {
        if (cancellable?.is_cancelled()) {
            reject(new DdcError('cancelled', 'ddcutil was cancelled'));
            return;
        }

        const executable = GLib.find_program_in_path(DDCUTIL_PROGRAM);
        if (!executable) {
            reject(new DdcError('not-installed', 'ddcutil is not installed'));
            return;
        }

        let process;
        try {
            process = Gio.Subprocess.new(
                [executable, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            reject(new DdcError('command-failed',
                `Could not start ddcutil: ${error.message}`));
            return;
        }

        // Cancelling the asynchronous read alone would leave ddcutil running
        // in the background, so terminate the process as well.
        let cancelId = 0;
        if (cancellable) {
            // Gio.Cancellable.connect() is g_cancellable_connect(), not the
            // GObject signal connector, and takes a single callback argument.
            cancelId = cancellable.connect(() => {
                try {
                    process.force_exit();
                } catch {
                    // The process already exited.
                }
            });
        }

        process.communicate_utf8_async(null, cancellable, (proc, result) => {
            if (cancelId) {
                cancellable.disconnect(cancelId);
                cancelId = 0;
            }

            if (cancellable?.is_cancelled()) {
                reject(new DdcError('cancelled', 'ddcutil was cancelled'));
                return;
            }

            let ok = false;
            let stdout = '';
            let stderr = '';

            try {
                [, stdout, stderr] = proc.communicate_utf8_finish(result);
                stdout = stdout ?? '';
                stderr = stderr ?? '';
                ok = proc.get_successful();
            } catch (error) {
                if (isCancelledError(error) || cancellable?.is_cancelled()) {
                    reject(new DdcError('cancelled', 'ddcutil was cancelled'));
                } else {
                    reject(new DdcError('command-failed',
                        `Could not communicate with ddcutil: ${error.message}`));
                }
                return;
            }

            resolve({ok, stdout, stderr});
        });
    });
}

/**
 * Parses the human-readable output of `ddcutil detect`. "Invalid display"
 * blocks (for example laptop panels) are ignored.
 *
 * @param {string} output stdout from `ddcutil detect`
 * @returns {object[]} detected DDC/CI monitors
 */
function parseDetectOutput(output) {
    const text = String(output ?? '').replace(/\r\n?/g, '\n');
    const blocks = text.split(
        /(?=^[ \t]*(?:Display\s+\d+|Invalid display)\b)/m);
    const monitors = [];
    const seenBuses = new Set();

    for (const block of blocks) {
        if (!/^[ \t]*Display\s+\d+\b/m.test(block))
            continue;

        const busMatch = block.match(/^[ \t]*I2C bus:[ \t]*\/dev\/i2c-(\d+)[ \t]*$/mi);
        if (!busMatch)
            continue;

        const busNumber = Number.parseInt(busMatch[1], 10);
        if (!Number.isInteger(busNumber) || seenBuses.has(busNumber))
            continue;

        const connectorMatch = block.match(/^[ \t]*DRM[_ ]connector:[ \t]*(\S+)[ \t]*$/mi);
        const modelMatch = block.match(/^[ \t]*Model:[ \t]*(.*?)[ \t]*$/mi);
        const manufacturerMatch = block.match(/^[ \t]*Mfg id:[ \t]*(.*?)[ \t]*$/mi);
        const serialMatch = block.match(/^[ \t]*Serial number:[ \t]*(.*?)[ \t]*$/mi);
        const monitorLineMatch = block.match(
            /^[ \t]*Monitor:[ \t]*([^:\n]*):([^:\n]*):(.*?)[ \t]*$/mi);

        const connector = connectorMatch?.[1]?.trim() ?? '';

        let manufacturer = manufacturerMatch?.[1]?.trim() ?? '';
        if (manufacturer.includes(' - ')) {
            const separatorIndex = manufacturer.indexOf(' - ');
            manufacturer = manufacturer.slice(separatorIndex + 3).trim();
        }

        let model = modelMatch?.[1]?.trim() ?? '';
        if (!model && monitorLineMatch?.[2]?.trim())
            model = monitorLineMatch[2].trim();
        if (!manufacturer && monitorLineMatch?.[1]?.trim())
            manufacturer = monitorLineMatch[1].trim();

        let serial = serialMatch?.[1]?.trim() ?? '';
        if (!serial && monitorLineMatch?.[3]?.trim())
            serial = monitorLineMatch[3].trim();

        let name = model;
        if (!name) {
            if (manufacturer)
                name = `${manufacturer} monitor`;
            else if (connector)
                name = connector;
            else
                name = `Monitor on i2c-${busNumber}`;
        }

        seenBuses.add(busNumber);
        monitors.push({
            busNumber,
            busPath: `/dev/i2c-${busNumber}`,
            connector,
            manufacturer,
            serial,
            model,
            name,
        });
    }

    return monitors;
}

/**
 * Parses either the regular or terse form of `ddcutil getvcp 10`.
 *
 * @param {string} output stdout from `ddcutil getvcp 10`
 * @returns {?{current: number, max: number}} parsed brightness values
 */
function parseVcpOutput(output) {
    const text = String(output ?? '');
    const regularMatch = text.match(
        /VCP\s+code\s+(?:0x)?10\b[^\n]*?current\s+value\s*=\s*(\d+)[^\n]*?max\s+value\s*=\s*(\d+)/i);
    const terseMatch = text.match(
        /^VCP\s+(?:0x)?10\s+\w+\s+(\d+)\s+(\d+)\s*$/mi);
    const match = regularMatch ?? terseMatch;
    if (!match)
        return null;

    const current = Number.parseInt(match[1], 10);
    const max = Number.parseInt(match[2], 10);
    if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0)
        return null;

    return {current: clamp(current, 0, max), max};
}

async function detectMonitors(cancellable) {
    const {ok, stdout, stderr} = await runDdcutil(['detect'], cancellable);
    const combined = `${stdout}\n${stderr}`;
    const monitors = parseDetectOutput(stdout);

    // A permission warning for an unrelated bus (for example a laptop panel)
    // must not hide monitors that were detected successfully.
    if (monitors.length > 0)
        return monitors;

    if (isPermissionError(combined)) {
        throw new DdcError('permission',
            'Permission denied while accessing the I2C bus');
    }

    if (!ok || /no\s+displays?\b|failed to detect any displays?/i.test(combined))
        throw new DdcError('no-monitors', 'No DDC/CI monitors were found');

    throw new DdcError('command-failed',
        firstNonEmptyLine(combined) || 'ddcutil detect failed');
}

async function readMonitorBrightness(busNumber, cancellable) {
    const {ok, stdout, stderr} = await runDdcutil(
        ['--bus', String(busNumber), 'getvcp', BRIGHTNESS_VCP],
        cancellable);
    const combined = `${stdout}\n${stderr}`;
    const parsed = parseVcpOutput(stdout);

    if (ok && parsed)
        return parsed;

    if (isPermissionError(combined))
        throw new DdcError('permission', 'Permission denied while accessing the I2C bus');
    if (looksLikeUnsupportedVcp(combined))
        throw new DdcError('unsupported', 'Brightness control (VCP 0x10) is not supported');
    throw new DdcError('read-failed',
        firstNonEmptyLine(combined) || 'Could not read VCP feature 0x10');
}

async function writeMonitorBrightness(busNumber, rawValue, cancellable) {
    const {ok, stdout, stderr} = await runDdcutil(
        ['--bus', String(busNumber), 'setvcp', BRIGHTNESS_VCP, String(rawValue)],
        cancellable);
    const combined = `${stdout}\n${stderr}`;
    const reportedError = !ok ||
        /\bDDC communication failed\b|verification failed|^\s*Error:/mi.test(combined);

    if (!reportedError)
        return;

    if (isPermissionError(combined))
        throw new DdcError('permission', 'Permission denied while accessing the I2C bus');
    if (looksLikeUnsupportedVcp(combined))
        throw new DdcError('unsupported', 'Brightness control (VCP 0x10) is not supported');
    throw new DdcError('write-failed',
        firstNonEmptyLine(combined) || 'ddcutil setvcp failed');
}

function describeDetectError(error) {
    switch (error?.kind) {
    case 'not-installed':
        return {
            title: 'ddcutil is not installed',
            detail: 'Install ddcutil with your package manager, then click Retry.',
        };
    case 'permission':
        return {
            title: 'No permission to access the I²C bus',
            detail: 'Add your user to the i2c group, then log out and back in.',
        };
    case 'no-monitors':
        return {
            title: 'No DDC/CI monitors found',
            detail: 'Make sure DDC/CI is enabled in the monitor’s on-screen menu, then click Retry.',
        };
    default:
        return {
            title: 'Could not detect external monitors',
            detail: 'Make sure the monitor is on and connected. Run “ddcutil detect” in a terminal for details, then click Retry.',
        };
    }
}

function describeMonitorError(error) {
    switch (error?.kind) {
    case 'permission':
        return {
            title: 'No permission to access the I²C bus',
            detail: 'Add your user to the i2c group, then log out and back in.',
        };
    case 'unsupported':
        return {
            title: 'Brightness control is not supported',
            detail: 'This monitor does not provide VCP feature 0x10 (brightness).',
        };
    default:
        return {
            title: 'Could not read brightness',
            detail: 'DDC/CI communication failed. Check that the monitor is on and DDC/CI is enabled.',
        };
    }
}

function describeRuntimeError(error) {
    switch (error?.kind) {
    case 'permission':
        return 'Add your user to the i2c group, then log out and back in.';
    case 'unsupported':
        return 'This monitor does not provide VCP feature 0x10 (brightness).';
    default:
        return 'DDC/CI communication failed. The monitor may be off or asleep.';
    }
}

function createVerticalBox(params = {}) {
    const box = new St.BoxLayout(params);
    if (BOX_LAYOUT_HAS_ORIENTATION)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function createWrappingLabel(text, styleClass) {
    const label = new St.Label({
        text,
        style_class: styleClass,
        x_expand: true,
    });
    label.clutter_text.line_wrap = true;
    label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

const ExternalBrightnessItem = GObject.registerClass(
class ExternalBrightnessItem extends QuickSlider {
    _init() {
        super._init({
            iconName: MENU_ICON,
            menuEnabled: true,
        });

        this.slider.accessible_name = 'External monitor brightness';
        if (this._menuButton)
            this._menuButton.accessible_name = 'Open external monitor brightness menu';
        this.menu.setHeader(MENU_ICON, MENU_TITLE, '');

        this._active = true;
        this._destroying = false;
        this._destroyed = false;
        this._menuGone = false;
        this._itemGone = false;
        this._generation = 0;
        this._cancellables = new Set();

        this._monitors = [];
        this._selectedId = null;
        this._syncAll = false;
        this._state = 'loading';
        this._globalError = null;
        this._runtimeErrors = new Map();
        this._programmaticMain = false;

        this._syncItem = null;
        this._runtimeStatus = null;
        this._mainSliderBin = this.slider.get_parent();

        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);

        this._mainSliderId = this.slider.connect('notify::value',
            () => this._onMainSliderChanged());
        this._menuOpenId = this.menu.connect('open-state-changed',
            (_menu, isOpen) => {
                if (isOpen && this._active && !this._destroying)
                    this._onMenuOpened();
            });

        // The menu actor is parented to the Quick Settings overlay rather than
        // to this item, and the item itself can be disposed by the Shell during
        // shutdown without calling our destroy(). Watch both so pending
        // async work is always cancelled before it can touch disposed actors.
        this._menuDestroyedId = this.menu.connect('destroy',
            () => this._onMenuDestroyed());
        this._itemDestroyedId = this.connect('destroy',
            () => this._onItemDestroyed());

        this.refresh().catch(error => this._logUnexpectedError(error));
    }

    _logUnexpectedError(error) {
        if (!isCancelledError(error))
            console.warn(`External Monitor Brightness: ${error?.message ?? error}`);
    }

    _isCurrent(generation) {
        return this._active && !this._destroying && !this._destroyed &&
            generation === this._generation;
    }

    _newCancellable() {
        const cancellable = new Gio.Cancellable();
        this._cancellables.add(cancellable);
        return cancellable;
    }

    async _callDdc(operation) {
        const cancellable = this._newCancellable();
        try {
            return await operation(cancellable);
        } finally {
            this._cancellables.delete(cancellable);
        }
    }

    _cancelPendingWork() {
        for (const monitor of this._monitors) {
            if (monitor.timerId) {
                GLib.source_remove(monitor.timerId);
                monitor.timerId = 0;
            }
        }

        for (const cancellable of this._cancellables)
            cancellable.cancel();
        this._cancellables.clear();
    }

    _abortWork() {
        this._active = false;
        this._generation++;
        this._cancelPendingWork();

        this._monitors = [];
        this._syncAll = false;
        this._runtimeErrors.clear();
        this._syncItem = null;
        this._runtimeStatus = null;
        this._section = null;
        this._mainSliderBin = null;
    }

    _onMenuDestroyed() {
        this._menuGone = true;
        this._menuDestroyedId = 0;
        this._menuOpenId = 0;

        if (this._destroying || this._destroyed)
            return;

        this._abortWork();
    }

    _onItemDestroyed() {
        this._itemGone = true;
        this._itemDestroyedId = 0;
        this._mainSliderId = 0;

        if (this._destroying || this._destroyed)
            return;

        this._abortWork();
    }

    async refresh() {
        if (!this._active || this._destroying || this._destroyed)
            return;

        const generation = ++this._generation;
        const previousSelection = this._selectedId;

        this._cancelPendingWork();
        this._monitors = [];
        this._selectedId = null;
        this._runtimeErrors.clear();
        this._runtimeStatus = null;
        this._syncItem = null;
        this._state = 'loading';
        this._globalError = null;

        this._setMainSliderEnabled(false);
        this._setMainSliderValue(0);
        this._rebuildMenu();

        let detected;
        try {
            detected = await this._callDdc(cancellable => detectMonitors(cancellable));
        } catch (error) {
            if (!this._isCurrent(generation) || isCancelledError(error))
                return;
            this._enterErrorState(toDdcError(error));
            return;
        }

        if (!this._isCurrent(generation))
            return;

        const counts = new Map();
        const baseNames = detected.map(info => info.name);
        for (const name of baseNames)
            counts.set(name, (counts.get(name) ?? 0) + 1);

        const monitors = detected.map((info, index) => {
            let name = baseNames[index];
            if (counts.get(name) > 1) {
                const suffix = info.connector || `i2c-${info.busNumber}`;
                name = `${name} (${suffix})`;
            }
            return this._createMonitor(info, name);
        });

        const results = await Promise.all(monitors.map(async monitor => {
            try {
                const reading = await this._callDdc(cancellable =>
                    readMonitorBrightness(monitor.busNumber, cancellable));
                monitor.available = true;
                monitor.max = reading.max;
                monitor.value = clamp(
                    Math.round(reading.current / reading.max * 100), 0, 100);
                monitor.error = null;
            } catch (error) {
                monitor.available = false;
                monitor.error = toDdcError(error, 'read-failed');
            }
            return monitor;
        }));

        if (!this._isCurrent(generation))
            return;

        this._monitors = results;

        const available = this._availableMonitors();
        const selected = available.find(monitor => monitor.id === previousSelection) ??
            available[0] ?? null;
        this._selectedId = selected?.id ?? null;

        if (available.length < 2)
            this._syncAll = false;

        this._state = 'ready';
        this._rebuildMenu();
        this._setMainSliderEnabled(available.length > 0);
        this._setMainSliderFromSelected();
        this._updateHeader();
    }

    _enterErrorState(error) {
        this._state = 'error';
        this._globalError = error;
        this._monitors = [];
        this._selectedId = null;
        this._syncAll = false;
        this._runtimeErrors.clear();
        this._runtimeStatus = null;
        this._syncItem = null;

        this._setMainSliderEnabled(false);
        this._setMainSliderValue(0);
        this._rebuildMenu();
    }

    _createMonitor(info, name) {
        return {
            id: `i2c-${info.busNumber}`,
            busNumber: info.busNumber,
            busPath: info.busPath,
            connector: info.connector,
            manufacturer: info.manufacturer,
            serial: info.serial,
            name,
            available: false,
            value: 0,
            max: 100,
            error: null,
            labelItem: null,
            percentLabel: null,
            slider: null,
            sliderBin: null,
            sliderItem: null,
            sliderChangedId: 0,
            suppressSlider: false,
            timerId: 0,
            writing: false,
            needsPush: false,
        };
    }

    _availableMonitors() {
        return this._monitors.filter(monitor => monitor.available);
    }

    _selectedAvailableMonitor() {
        return this._availableMonitors()
            .find(monitor => monitor.id === this._selectedId) ?? null;
    }

    _addStatusContent(title, detail) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'external-monitor-brightness-status-item',
        });

        const box = createVerticalBox({
            x_expand: true,
            y_expand: true,
        });
        const titleLabel = createWrappingLabel(
            title, 'external-monitor-brightness-status-title');
        const detailLabel = createWrappingLabel(
            detail, 'external-monitor-brightness-status-detail');

        titleLabel.visible = Boolean(title);
        detailLabel.visible = Boolean(detail);
        box.add_child(titleLabel);
        box.add_child(detailLabel);
        item.add_child(box);

        return {item, titleLabel, detailLabel};
    }

    _addStatusItem(title, detail, styleClass = null) {
        const status = this._addStatusContent(title, detail);
        if (styleClass)
            status.item.add_style_class_name(styleClass);
        this._section.addMenuItem(status.item);
        return status;
    }

    _clearMonitorWidgets(monitor) {
        if (!this._menuGone && monitor.slider && monitor.sliderChangedId) {
            monitor.slider.disconnect(monitor.sliderChangedId);
            monitor.sliderChangedId = 0;
        }
        monitor.sliderChangedId = 0;
        monitor.labelItem = null;
        monitor.percentLabel = null;
        monitor.slider = null;
        monitor.sliderBin = null;
        monitor.sliderItem = null;
        monitor.suppressSlider = false;
    }

    _rebuildMenu() {
        if (!this._active || this._destroying || this._destroyed ||
            this._menuGone || !this.menu || !this._section)
            return;

        for (const monitor of this._monitors)
            this._clearMonitorWidgets(monitor);

        if (this._syncItem) {
            this._syncItem.destroy();
            this._syncItem = null;
        }

        this._section.removeAll();
        this._runtimeStatus = null;

        if (this._state === 'loading') {
            this._addStatusItem('Detecting monitors…', '');
        } else if (this._state === 'error') {
            const description = describeDetectError(this._globalError);
            this._addStatusItem(description.title, description.detail);

            const retryItem = new PopupMenu.PopupImageMenuItem(
                'Retry', 'view-refresh-symbolic');
            retryItem.connect('activate', () => {
                // Let the menu finish its activation/close handling first.
                Promise.resolve().then(() => {
                    if (this._active && !this._destroying && !this._destroyed) {
                        this.refresh()
                            .catch(error => this._logUnexpectedError(error));
                    }
                });
            });
            this._section.addMenuItem(retryItem);
        } else {
            const available = this._availableMonitors();
            if (available.length < 2)
                this._syncAll = false;

            for (const monitor of this._monitors)
                this._addMonitorItem(monitor);

            if (available.length > 1) {
                this._section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

                this._syncItem = new PopupMenu.PopupSwitchMenuItem(
                    'Adjust all monitors together', this._syncAll);
                this._syncItem.connect('toggled', (_item, state) =>
                    this._onSyncToggled(state));
                this._section.addMenuItem(this._syncItem);
            }

            this._runtimeStatus = this._addStatusContent('', '');
            this._runtimeStatus.item.visible = false;
            this._section.addMenuItem(this._runtimeStatus.item);
            this._updateRuntimeStatus();
        }

        this._updateHeader();
    }

    _addMonitorItem(monitor) {
        const multiple = this._monitors.length > 1;

        const labelItem = new PopupMenu.PopupMenuItem(monitor.name, {
            reactive: monitor.available,
            can_focus: monitor.available,
        });
        labelItem.label.x_expand = true;

        const percentLabel = new St.Label({
            text: monitor.available ? `${monitor.value}%` : '—',
            style_class: 'external-monitor-brightness-percent',
            y_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
        });
        labelItem.add_child(percentLabel);

        monitor.labelItem = labelItem;
        monitor.percentLabel = percentLabel;

        if (monitor.available) {
            if (multiple) {
                labelItem.setOrnament(monitor.id === this._selectedId
                    ? PopupMenu.Ornament.CHECK
                    : PopupMenu.Ornament.NONE);
            } else {
                labelItem.setOrnament(PopupMenu.Ornament.HIDDEN);
            }
            labelItem.connect('activate', () => this._selectMonitor(monitor.id));
        } else {
            labelItem.setOrnament(multiple
                ? PopupMenu.Ornament.NONE
                : PopupMenu.Ornament.HIDDEN);
        }

        this._section.addMenuItem(labelItem);

        if (!monitor.available) {
            const description = describeMonitorError(monitor.error);
            this._addStatusItem(description.title, description.detail,
                'external-monitor-brightness-monitor-error');
            return;
        }

        const slider = new Slider(monitor.value / 100);
        slider.accessible_name = `${monitor.name} brightness`;

        const sliderBin = new St.Bin({
            style_class: 'slider-bin',
            child: slider,
            reactive: true,
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const sliderItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'external-monitor-brightness-monitor-slider',
        });
        sliderItem.add_child(sliderBin);
        this._section.addMenuItem(sliderItem);

        monitor.slider = slider;
        monitor.sliderBin = sliderBin;
        monitor.sliderItem = sliderItem;

        monitor.sliderChangedId = slider.connect('notify::value',
            () => this._onMonitorSliderChanged(monitor));
    }

    _updateHeader() {
        if (!this._active || this._destroying || this._destroyed ||
            this._menuGone || !this.menu || !this._section)
            return;

        let subtitle = '';

        if (this._state === 'loading') {
            subtitle = 'Detecting monitors…';
        } else if (this._state === 'error') {
            subtitle = 'Unavailable';
        } else {
            const available = this._availableMonitors();
            if (available.length === 0) {
                subtitle = 'No controllable monitors';
            } else if (this._syncAll && available.length > 1) {
                subtitle = `All monitors (${available.length})`;
            } else {
                subtitle = this._selectedAvailableMonitor()?.name ?? '';
            }
        }

        this.menu.setHeader(MENU_ICON, MENU_TITLE, subtitle);
    }

    _onMenuOpened() {
        // The header and status items can change while the menu is closed.
        this._updateHeader();
        this._updateRuntimeStatus();
    }

    _setMainSliderEnabled(enabled) {
        this.slider.reactive = enabled;
        this.slider.can_focus = enabled;

        if (this._mainSliderBin) {
            this._mainSliderBin.reactive = enabled;
            this._mainSliderBin.can_focus = enabled;
        }

        if (enabled)
            this.remove_style_class_name('external-monitor-brightness-unavailable');
        else
            this.add_style_class_name('external-monitor-brightness-unavailable');
    }

    _setMainSliderValue(value) {
        this._programmaticMain = true;
        this.slider.value = clamp(value, 0, 1);
        this._programmaticMain = false;
    }

    _setMainSliderFromSelected() {
        const selected = this._selectedAvailableMonitor();
        this._setMainSliderValue(selected ? selected.value / 100 : 0);
    }

    _onMainSliderChanged() {
        if (this._programmaticMain || !this._active || this._destroying)
            return;
        if (this._state !== 'ready')
            return;

        const available = this._availableMonitors();
        if (available.length === 0)
            return;

        const percent = clamp(Math.round(this.slider.value * 100), 0, 100);

        if (this._syncAll) {
            for (const monitor of available)
                this._setMonitorValue(monitor, percent);
        } else {
            const selected = this._selectedAvailableMonitor();
            if (!selected)
                return;
            this._setMonitorValue(selected, percent);
        }

        this._updateHeader();
    }

    _onMonitorSliderChanged(monitor) {
        if (!this._active || this._destroying || monitor.suppressSlider ||
            !monitor.available || !monitor.slider)
            return;

        const percent = clamp(Math.round(monitor.slider.value * 100), 0, 100);

        this._selectMonitor(monitor.id, {updateMain: false});

        const targets = this._syncAll ? this._availableMonitors() : [monitor];
        for (const target of targets)
            this._setMonitorValue(target, percent);

        this._setMainSliderValue(percent / 100);
        this._updateHeader();
    }

    _selectMonitor(id, {updateMain = true} = {}) {
        const monitor = this._availableMonitors().find(item => item.id === id);
        if (!monitor)
            return;

        if (this._selectedId !== id) {
            this._selectedId = id;
            this._syncOrnaments();
        }

        if (updateMain)
            this._setMainSliderFromSelected();
        this._updateHeader();
    }

    _syncOrnaments() {
        const available = this._availableMonitors();
        const showSelection = available.length > 1;

        for (const monitor of this._monitors) {
            if (!monitor.labelItem)
                continue;

            let ornament = PopupMenu.Ornament.HIDDEN;
            if (showSelection) {
                ornament = monitor.available && monitor.id === this._selectedId
                    ? PopupMenu.Ornament.CHECK
                    : PopupMenu.Ornament.NONE;
            }
            monitor.labelItem.setOrnament(ornament);
        }
    }

    _onSyncToggled(state) {
        if (!this._active || this._destroying)
            return;

        this._syncAll = state;
        if (state) {
            const selected = this._selectedAvailableMonitor();
            if (selected) {
                const percent = selected.value;
                for (const monitor of this._availableMonitors())
                    this._setMonitorValue(monitor, percent);
                this._setMainSliderValue(percent / 100);
            }
        }

        this._updateHeader();
    }

    _setMonitorValue(monitor, percent) {
        monitor.value = percent;

        if (monitor.percentLabel)
            monitor.percentLabel.text = `${percent}%`;

        if (monitor.slider) {
            monitor.suppressSlider = true;
            monitor.slider.value = percent / 100;
            monitor.suppressSlider = false;
        }

        this._scheduleBrightnessWrite(monitor);
    }

    _scheduleBrightnessWrite(monitor) {
        if (!this._active || this._destroying || !monitor.available)
            return;

        if (monitor.timerId) {
            GLib.source_remove(monitor.timerId);
            monitor.timerId = 0;
        }

        monitor.timerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, SET_DEBOUNCE_MS, () => {
                monitor.timerId = 0;
                if (this._active && !this._destroying && !this._destroyed) {
                    this._pushBrightness(monitor)
                        .catch(error => this._logUnexpectedError(error));
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    async _pushBrightness(monitor) {
        if (!this._active || this._destroying || !monitor.available)
            return;

        if (monitor.writing) {
            monitor.needsPush = true;
            return;
        }

        const percent = clamp(Math.round(monitor.value), 0, 100);
        const max = monitor.max > 0 ? monitor.max : 100;
        const rawValue = clamp(Math.round(percent * max / 100), 0, max);
        const generation = this._generation;

        monitor.writing = true;
        monitor.needsPush = false;

        try {
            await this._callDdc(cancellable =>
                writeMonitorBrightness(monitor.busNumber, rawValue, cancellable));

            if (!this._isCurrent(generation))
                return;

            monitor.writing = false;
            this._runtimeErrors.delete(monitor.id);
            this._updateRuntimeStatus();
        } catch (error) {
            if (!this._isCurrent(generation))
                return;

            monitor.writing = false;
            if (!isCancelledError(error)) {
                this._runtimeErrors.set(monitor.id, {
                    monitorName: monitor.name,
                    error: toDdcError(error, 'write-failed'),
                });
                this._updateRuntimeStatus();
            }
        }

        if (monitor.needsPush && this._isCurrent(generation) && !monitor.timerId) {
            monitor.needsPush = false;
            this._pushBrightness(monitor)
                .catch(error => this._logUnexpectedError(error));
        }
    }

    _updateRuntimeStatus() {
        const status = this._runtimeStatus;
        if (!status)
            return;

        const entry = this._runtimeErrors.values().next().value;
        if (!entry) {
            status.item.visible = false;
            status.titleLabel.text = '';
            status.detailLabel.text = '';
            return;
        }

        status.titleLabel.text = `Could not change brightness on ${entry.monitorName}`;
        status.detailLabel.text = describeRuntimeError(entry.error);
        status.titleLabel.visible = true;
        status.detailLabel.visible = true;
        status.item.visible = true;
    }

    destroy() {
        if (this._destroying || this._destroyed)
            return;

        this._destroying = true;
        this._active = false;
        this._generation++;
        this._cancelPendingWork();

        if (!this._itemGone) {
            if (this._mainSliderId) {
                this.slider.disconnect(this._mainSliderId);
                this._mainSliderId = 0;
            }
            if (this._itemDestroyedId) {
                this.disconnect(this._itemDestroyedId);
                this._itemDestroyedId = 0;
            }
        }

        if (!this._menuGone && this.menu) {
            for (const monitor of this._monitors)
                this._clearMonitorWidgets(monitor);

            if (this._syncItem) {
                this._syncItem.destroy();
                this._syncItem = null;
            }

            if (this._section) {
                this._section.destroy();
                this._section = null;
            }

            if (this._menuOpenId) {
                this.menu.disconnect(this._menuOpenId);
                this._menuOpenId = 0;
            }
            if (this._menuDestroyedId) {
                this.menu.disconnect(this._menuDestroyedId);
                this._menuDestroyedId = 0;
            }

            // The menu actor lives in the Quick Settings overlay rather than
            // in the item, so destroy it explicitly before the item itself.
            this.menu.destroy();
            this.menu = null;
        }

        this._menuGone = true;
        this._section = null;
        this._monitors = [];
        this._syncAll = false;
        this._runtimeErrors.clear();
        this._syncItem = null;
        this._runtimeStatus = null;
        this._mainSliderBin = null;
        this._destroying = false;
        this._destroyed = true;

        if (!this._itemGone) {
            this._itemGone = true;
            super.destroy();
        }
    }
});

export default class ExternalMonitorBrightnessExtension extends Extension {
    enable() {
        this._placementTimeoutId = 0;
        this._placementAttempts = 0;
        this._item = new ExternalBrightnessItem();
        this._tryPlaceItem();
    }

    disable() {
        if (this._placementTimeoutId) {
            GLib.source_remove(this._placementTimeoutId);
            this._placementTimeoutId = 0;
        }

        this._item?.destroy();
        this._item = null;
        this._placementAttempts = 0;
    }

    _findNativeBrightnessItem(quickSettings, menu) {
        const grid = menu?._grid;
        if (!grid)
            return null;

        const nativeItems = quickSettings._brightness?.quickSettingsItems;
        if (Array.isArray(nativeItems)) {
            const nativeItem = nativeItems.find(item =>
                item && item !== this._item && item.get_parent?.() === grid);
            if (nativeItem)
                return nativeItem;
        }

        // Fallback for a renamed indicator: locate the native slider by icon.
        for (const child of grid.get_children()) {
            if (child === this._item)
                continue;
            if (child.iconName === 'display-brightness-symbolic' ||
                child.constructor?.name === 'BrightnessItem')
                return child;
        }

        return null;
    }

    _tryPlaceItem() {
        if (!this._item)
            return false;

        const quickSettings = Main.panel.statusArea?.quickSettings;
        const menu = quickSettings?.menu;

        if (!quickSettings || !menu) {
            this._placementAttempts++;
            if (this._placementAttempts < PLACEMENT_MAX_ATTEMPTS)
                this._schedulePlacementRetry();
            else
                console.warn(`${this.metadata.uuid}: Quick Settings menu was not found`);
            return false;
        }

        // `_brightness` is a SystemIndicator; its BrightnessItem is the
        // QuickSlider inside `_brightness.quickSettingsItems`, which in turn
        // is a child of `menu._grid`. Inserting before its next sibling puts
        // us directly below it, spanning both Quick Settings columns.
        const nativeItem = this._findNativeBrightnessItem(quickSettings, menu);
        if (nativeItem) {
            const sibling = nativeItem.get_next_sibling();
            if (sibling)
                menu.insertItemBefore(this._item, sibling, QUICK_SETTINGS_COLUMNS);
            else
                menu.addItem(this._item, QUICK_SETTINGS_COLUMNS);
            return true;
        }

        this._placementAttempts++;
        if (this._placementAttempts < PLACEMENT_MAX_ATTEMPTS) {
            this._schedulePlacementRetry();
            return false;
        }

        // The native brightness item may not exist at all (for example on a
        // desktop without a backlight). Fall back to the end of the regular
        // items, before the background-apps section when it is available.
        const backgroundItems = quickSettings._backgroundApps?.quickSettingsItems;
        const backgroundItem = Array.isArray(backgroundItems)
            ? backgroundItems.find(item =>
                item && item.get_parent?.() === menu._grid) ?? null
            : null;

        if (backgroundItem)
            menu.insertItemBefore(this._item, backgroundItem, QUICK_SETTINGS_COLUMNS);
        else
            menu.addItem(this._item, QUICK_SETTINGS_COLUMNS);

        return true;
    }

    _schedulePlacementRetry() {
        if (this._placementTimeoutId || !this._item)
            return;

        this._placementTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, PLACEMENT_RETRY_MS, () => {
                this._placementTimeoutId = 0;
                this._tryPlaceItem();
                return GLib.SOURCE_REMOVE;
            });
    }
}
