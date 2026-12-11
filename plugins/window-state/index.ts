/**
 * plugins/window-state/index.js
 *
 * Window-state plugin - keeps the main window's position, size and maximized
 * state across hide/show on Linux (fixes #96).
 *
 * Hiding a window unmaps it, and on X11/XWayland the window manager does not
 * reliably bring it back the way it was:
 *  - Zalo's close handler calls `unmaximize()` right before `hide()`. The WM
 *    never gets to process the unmaximize, so Electron and the WM disagree on
 *    the state and the window comes back maximized or at the wrong place.
 *  - mutter forgets the "restore" geometry of a window that was hidden while
 *    maximized, so un-maximizing afterwards picks an arbitrary size.
 *  - With start-hidden, Zalo's startup `maximize()` maps the window while it is
 *    being hidden, and it ends up covering the screen from (0,0) without being
 *    maximized, so the maximize button does nothing.
 *
 * The plugin remembers the last normal bounds and the maximized flag while
 * the window is visible, and puts them back every time the window is shown,
 * whoever shows it (tray, second instance, notification, Zalo itself).
 *
 * The state is also written to `stateFile` and applied on the first show
 * after a restart. Zalo only restores its saved position when the display id
 * matches, and on XWayland that id changes between sessions, so an autostarted
 * (--hidden) Zalo otherwise came back centered at its default size.
 */

'use strict';

const fs = require('fs');

// Let the WM finish mapping the window before correcting it.
const DEFAULT_SETTLE_MS = 80;
// Coalesce bursts of move/resize events.
const DEFAULT_SAVE_DELAY_MS = 250;
// The main window doubles as the login window (min width 420). Only the chat
// layout (min width 550) is saved and restored.
const MIN_MAIN_LAYOUT_WIDTH = 500;

interface Bounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

interface ScreenApi {
    getDisplayMatching(bounds: Bounds): { workArea: Bounds } | null;
}

interface WindowStateWindow {
    isDestroyed(): boolean;
    getMinimumSize(): [number, number];
    isMaximized(): boolean;
    getNormalBounds(): Bounds;
    getBounds(): Bounds;
    isVisible(): boolean;
    isMinimized(): boolean;
    isFullScreen(): boolean;
    setBounds(bounds: Bounds, animate?: boolean): void;
    setSize(width: number, height: number, animate?: boolean): void;
    hide(...args: unknown[]): unknown;
    unmaximize(...args: unknown[]): unknown;
    maximize(): void;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    once(event: string, listener: (...args: unknown[]) => void): unknown;
}

interface WindowStateTimers {
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(timer: unknown): void;
}

interface WindowStateOptions {
    screen?: ScreenApi | null;
    canPosition?: boolean;
    settleMs?: number;
    saveDelayMs?: number;
    stateFile?: string | null;
    timers?: WindowStateTimers;
}

function boundsEqual(a: Bounds | null, b: Bounds | null): boolean {
    return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isValidBounds(b: unknown): b is Bounds {
    if (!b || typeof b !== 'object') return false;
    const candidate = b as Partial<Bounds>;
    return (
        [candidate.x, candidate.y, candidate.width, candidate.height].every(Number.isFinite) &&
        Number(candidate.width) > 0 &&
        Number(candidate.height) > 0
    );
}

function readStateFile(file: string | null): { bounds: Bounds; maximized: boolean } | null {
    if (!file) return null;
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
            bounds?: unknown;
            maximized?: unknown;
        };
        if (!isValidBounds(data.bounds)) return null;
        return { bounds: data.bounds, maximized: data.maximized === true };
    } catch (_) {
        return null;
    }
}

// Clamp bounds into the work area of the display they belong to, so a window
// saved on a monitor that is gone does not come back off-screen.
function fitToScreen(bounds: Bounds | null, screen: ScreenApi | null): Bounds | null {
    if (!bounds || !screen) return bounds;
    const display = screen.getDisplayMatching(bounds);
    if (!display || !display.workArea) return bounds;
    const area = display.workArea;
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
    const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
    return { x, y, width, height };
}

function createWindowStateController({
    screen = null,
    // Native Wayland windows cannot be positioned, only sized and maximized.
    canPosition = true,
    settleMs = DEFAULT_SETTLE_MS,
    saveDelayMs = DEFAULT_SAVE_DELAY_MS,
    // JSON file keeping the state across restarts; null disables it.
    stateFile = null,
    timers = { setTimeout, clearTimeout },
}: WindowStateOptions = {}) {
    let win: WindowStateWindow | null = null;
    let normalBounds: Bounds | null = null;
    let maximized = false;
    // State to restore on the next show, taken when the window gets hidden.
    let pending: { maximized: boolean; bounds: Bounds | null } | null = null;
    // After re-showing a maximized window, the WM's restore geometry is gone:
    // put our own back on the first un-maximize.
    let fixNextUnmaximize = false;
    let saveTimer: unknown = null;
    let restoreTimer: unknown = null;
    let restoring = false;
    let suppressUnmaximize = false;
    // State saved by the previous run, applied once the chat layout is shown.
    let savedState: { bounds: Bounds | null; maximized: boolean } | null = readStateFile(stateFile);
    let lastWritten: string | null = null;

    function alive(): boolean {
        return Boolean(win && !win.isDestroyed());
    }

    function isMainLayout(): boolean {
        return Boolean(win && win.getMinimumSize()[0] >= MIN_MAIN_LAYOUT_WIDTH);
    }

    function writeStateFile() {
        if (!stateFile || !isValidBounds(normalBounds) || !isMainLayout()) return;
        const data = JSON.stringify({ bounds: normalBounds, maximized });
        if (data === lastWritten) return;
        try {
            fs.writeFileSync(stateFile, data);
            lastWritten = data;
        } catch (_) {}
    }

    function readState() {
        const target = win;
        if (!target) return;
        maximized = target.isMaximized();
        normalBounds = maximized ? target.getNormalBounds() : target.getBounds();
    }

    function save() {
        saveTimer = null;
        const target = win;
        if (
            !alive() ||
            !target ||
            restoring ||
            !target.isVisible() ||
            target.isMinimized() ||
            target.isFullScreen()
        )
            return;
        readState();
        writeStateFile();
    }

    function scheduleSave() {
        if (saveTimer) timers.clearTimeout(saveTimer);
        saveTimer = timers.setTimeout(save, saveDelayMs);
    }

    // Called just before the window is hidden, while its state is still right.
    function snapshot() {
        const target = win;
        if (!alive() || !target || !target.isVisible() || target.isMinimized()) return;
        if (saveTimer) {
            timers.clearTimeout(saveTimer);
            saveTimer = null;
        }
        if (!target.isFullScreen()) readState();
        pending = { maximized, bounds: normalBounds };
        writeStateFile();
    }

    function applyBounds(bounds: Bounds): void {
        const target = fitToScreen(bounds, screen);
        if (!target || !win) return;
        if (canPosition) {
            if (!boundsEqual(win.getBounds(), target)) win.setBounds(target, false);
        } else {
            win.setSize(target.width, target.height, false);
        }
    }

    function canRestore(): boolean {
        return Boolean(
            alive() && win && win.isVisible() && !win.isMinimized() && !win.isFullScreen(),
        );
    }

    function restore() {
        restoreTimer = null;
        let state = pending;
        pending = null;
        if (!state && savedState && canRestore() && isMainLayout()) {
            state = savedState;
            savedState = null;
        }
        const target = win;
        if (!state || !target || !canRestore()) return;
        // Whatever gets restored now supersedes the previous run's state.
        savedState = null;

        restoring = true;
        try {
            if (state.maximized) {
                if (!target.isMaximized()) {
                    if (state.bounds) applyBounds(state.bounds);
                    target.maximize();
                }
                fixNextUnmaximize = !!state.bounds;
            } else if (state.bounds) {
                if (target.isMaximized()) target.unmaximize();
                applyBounds(state.bounds);
            }
        } finally {
            restoring = false;
        }
    }

    function scheduleRestore() {
        if (!pending && !savedState) return;
        if (restoreTimer) timers.clearTimeout(restoreTimer);
        restoreTimer = timers.setTimeout(restore, settleMs);
    }

    // Zalo switches from the login layout to the chat layout by resizing the
    // same window, which is when the previous run's state can be applied.
    function onResize(): void {
        if (savedState) scheduleRestore();
        scheduleSave();
    }

    function onUnmaximize(): void {
        const bounds = normalBounds;
        if (fixNextUnmaximize && !restoring && bounds) {
            fixNextUnmaximize = false;
            // Let the WM apply its own geometry first, then replace it.
            timers.setTimeout(() => {
                const target = win;
                if (target && !target.isDestroyed() && !target.isMaximized()) applyBounds(bounds);
            }, settleMs);
        }
        scheduleSave();
    }

    // Our close listener runs before Zalo's, so the snapshot still sees the
    // maximized state, and Zalo's unmaximize() before hide() is skipped.
    function onClose(): void {
        snapshot();
        suppressUnmaximize = true;
        timers.setTimeout(() => {
            suppressUnmaximize = false;
        }, 0);
    }

    function attach(target: WindowStateWindow): boolean {
        if (win || !target || target.isDestroyed()) return false;
        win = target;

        const originalHide = win.hide;
        win.hide = function (this: WindowStateWindow, ...args: unknown[]) {
            snapshot();
            return originalHide.apply(this, args);
        };
        const originalUnmaximize = win.unmaximize;
        win.unmaximize = function (this: WindowStateWindow, ...args: unknown[]) {
            if (suppressUnmaximize) return undefined;
            return originalUnmaximize.apply(this, args);
        };

        normalBounds = win.getNormalBounds();
        maximized = win.isMaximized();

        win.on('close', onClose);
        win.on('show', scheduleRestore);
        win.on('move', scheduleSave);
        win.on('resize', onResize);
        win.on('maximize', scheduleSave);
        win.on('unmaximize', onUnmaximize);
        win.once('closed', () => {
            if (saveTimer) timers.clearTimeout(saveTimer);
            if (restoreTimer) timers.clearTimeout(restoreTimer);
            win = null;
        });
        return true;
    }

    // Remember a maximize that happened while the window could not be shown
    // (start-hidden), so the first real show maximizes it properly.
    function requestMaximize(): void {
        if (savedState) {
            normalBounds = savedState.bounds;
            savedState = null;
        } else if (win && !win.isDestroyed()) {
            normalBounds = win.getNormalBounds();
        }
        maximized = true;
        pending = { maximized: true, bounds: normalBounds };
    }

    return {
        attach,
        requestMaximize,
    };
}

module.exports = { createWindowStateController, fitToScreen };
