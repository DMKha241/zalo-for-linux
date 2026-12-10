/**
 * plugins/tray-badge/index.ts
 *
 * Unread count on the tray icon. The StatusNotifierItem protocol used by KDE
 * and GNOME trays has no numeric-badge API, so the count is drawn onto the
 * icon image itself (badge-icon.ts).
 *
 * This is the only Linux badge owner: it installs `app.setBadgeCount`, which
 * Zalo calls with the unread total, and also follows the badge IPC/title
 * channels for updates that arrive before or outside that call.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { renderTrayBadge, decodePng } = require('./badge-icon');

interface BadgeWindow {
    on(event: 'page-title-updated', listener: (event: unknown, title: string) => void): unknown;
}

interface BadgeApp {
    setBadgeCount(count?: number): boolean;
    on(
        event: 'browser-window-created',
        listener: (event: unknown, window: BadgeWindow) => void,
    ): unknown;
    on(event: 'before-quit', listener: () => void): unknown;
}

interface BadgeIpcMain {
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
}

interface BadgeTray {
    isDestroyed(): boolean;
    setImage(image: unknown): void;
}

interface NativeImageModule {
    createFromBuffer(buffer: Buffer): unknown;
}

interface TrayBadgeContext {
    app: BadgeApp;
    ipcMain: BadgeIpcMain;
    tray: BadgeTray | null;
    nativeImage: NativeImageModule;
    appDir: string;
    iconPath: string;
}

// Square Zalo logos shipped in the app, in preference order; the first one
// that decodes as a plain 8-bit PNG is drawn on. Sourced from the app so
// Zalo's artwork stays out of this repo.
const BASE_CANDIDATES = [
    'pc-dist/favicon-256x256.png',
    'pc-dist/android-icon-192x192.png',
    'pc-dist/apple-icon-180x180.png',
    'pc-dist/favicon-512x512.png',
];

let _tray: BadgeTray | null = null;
let _nativeImage: NativeImageModule | null = null;
let _iconPath: string | null = null;
let _baseBuffer: Buffer | null = null;
let _lastCount = 0;

function register({ app, ipcMain, tray, nativeImage, appDir, iconPath }: TrayBadgeContext): void {
    if (process.platform !== 'linux' || !tray) return;

    const baseBuffer = readBaseIcon(appDir);
    if (!baseBuffer) {
        console.warn('tray-badge: no usable base icon, tray badge disabled');
        return;
    }

    _tray = tray;
    _nativeImage = nativeImage;
    _iconPath = iconPath;
    _baseBuffer = baseBuffer;

    app.setBadgeCount = (count?: number): boolean => {
        try {
            setCount(count);
            return true;
        } catch (error) {
            console.error('tray-badge: update failed', error);
            return false;
        }
    };

    ipcMain.on('zalo-notification-badge-count', (_event, rawCount) => {
        setCount(rawCount);
    });

    app.on('browser-window-created', (_event, win) => {
        win.on('page-title-updated', (_event, title) => {
            const count = parseTitleCount(title);
            if (count !== null) setCount(count);
        });
    });

    app.on('before-quit', () => {
        setCount(0);
    });
}

function readBaseIcon(appDir: string): Buffer | null {
    for (const rel of BASE_CANDIDATES) {
        try {
            const buffer = fs.readFileSync(path.join(appDir, rel));
            decodePng(buffer);
            return buffer;
        } catch {
            // Missing, or an encoding the decoder does not handle; try the next.
        }
    }
    return null;
}

function setCount(rawCount: unknown): void {
    const count = normalizeCount(rawCount);
    if (count === _lastCount) return;
    _lastCount = count;

    // main.js destroys the tray on quit, before the final zero count arrives.
    if (!_tray || _tray.isDestroyed() || !_nativeImage) return;

    _tray.setImage(
        count > 0 && _baseBuffer
            ? _nativeImage.createFromBuffer(renderTrayBadge(_baseBuffer, count))
            : _iconPath,
    );
}

function normalizeCount(rawCount: unknown): number {
    const count = Number.parseInt(String(rawCount), 10);
    if (!Number.isFinite(count) || count < 1) return 0;
    return Math.min(count, 9999);
}

function parseTitleCount(title: unknown): number | null {
    if (typeof title !== 'string') return null;

    const match =
        title.match(/^\s*\((\d+)\)/) || title.match(/\b(\d+)\s+(?:tin nhan|message|messages)\b/i);
    if (!match) return null;

    return normalizeCount(match[1]);
}

module.exports = { register, _private: { normalizeCount, parseTitleCount } };
