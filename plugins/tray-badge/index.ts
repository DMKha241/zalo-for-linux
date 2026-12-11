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
    createFromBitmap?(
        buffer: Buffer,
        options: { width: number; height: number; scaleFactor?: number },
    ): unknown;
}

interface DecodedImage {
    width: number;
    height: number;
    data: Uint8Array;
}

interface BadgeIconModule {
    renderTrayBadge(basePngBuffer: Buffer, count: number): Buffer;
    renderTrayBadgeBitmap(
        baseImage: DecodedImage,
        count: number,
    ): { width: number; height: number; data: Buffer };
    decodePng(buffer: Buffer): DecodedImage;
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

const RENDER_DELAY_MS = 200;

let _tray: BadgeTray | null = null;
let _nativeImage: NativeImageModule | null = null;
let _iconPath: string | null = null;
let _baseIconPaths: string[] = [];
let _baseBuffer: Buffer | null = null;
let _badgeIcon: BadgeIconModule | null = null;
let _lastCount = 0;
let _pendingCount = 0;
let _renderTimer: ReturnType<typeof setTimeout> | null = null;

function badgeIcon(): BadgeIconModule {
    if (!_badgeIcon) _badgeIcon = require('./badge-icon') as BadgeIconModule;
    return _badgeIcon;
}

function register({ app, ipcMain, tray, nativeImage, appDir, iconPath }: TrayBadgeContext): void {
    if (process.platform !== 'linux' || !tray) return;

    // Resolve the files now (cheap) but defer the PNG decode until a badge is
    // actually needed, so a quiet startup does not pay for zlib/the icon.
    const baseIconPaths = findBaseIcons(appDir);
    if (!baseIconPaths.length) {
        console.warn('tray-badge: no usable base icon, tray badge disabled');
        return;
    }

    _tray = tray;
    _nativeImage = nativeImage;
    _iconPath = iconPath;
    _baseIconPaths = baseIconPaths;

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

function findBaseIcons(appDir: string): string[] {
    return BASE_CANDIDATES.map((rel) => path.join(appDir, rel)).filter((file) =>
        fs.existsSync(file),
    );
}

function ensureBaseBuffer(): Buffer | null {
    if (_baseBuffer) return _baseBuffer;
    const icon = badgeIcon();
    for (const file of _baseIconPaths) {
        try {
            const buffer = fs.readFileSync(file);
            icon.decodePng(buffer); // validate once; the PNG stays small in memory
            _baseBuffer = buffer;
            return buffer;
        } catch {
            // Missing, or an encoding the decoder does not handle; try the next.
        }
    }
    console.warn('tray-badge: no usable base icon, tray badge disabled');
    _baseIconPaths = [];
    return null;
}

function applyCount(count: number): void {
    if (!_tray || _tray.isDestroyed() || !_nativeImage || count <= 0) return;
    const baseBuffer = ensureBaseBuffer();
    if (!baseBuffer) {
        _tray.setImage(_iconPath);
        return;
    }

    const icon = badgeIcon();
    if (typeof _nativeImage.createFromBitmap === 'function') {
        const bitmap = icon.renderTrayBadgeBitmap(icon.decodePng(baseBuffer), count);
        _tray.setImage(
            _nativeImage.createFromBitmap(bitmap.data, {
                width: bitmap.width,
                height: bitmap.height,
            }),
        );
        return;
    }

    // Older Electron: keep the PNG path as a fallback.
    _tray.setImage(_nativeImage.createFromBuffer(icon.renderTrayBadge(baseBuffer, count)));
}

function flushCount(): void {
    _renderTimer = null;
    const count = _pendingCount;
    if (!count) return;
    try {
        applyCount(count);
    } catch (error) {
        console.error('tray-badge: update failed', error);
    }
}

function setCount(rawCount: unknown): void {
    const count = normalizeCount(rawCount);
    if (count === _lastCount) return;
    _lastCount = count;

    // main.js destroys the tray on quit, before the final zero count arrives.
    if (!_tray || _tray.isDestroyed() || !_nativeImage) return;

    if (count === 0) {
        _pendingCount = 0;
        if (_renderTimer) {
            clearTimeout(_renderTimer);
            _renderTimer = null;
        }
        _tray.setImage(_iconPath);
        return;
    }

    // Unread counts often arrive in bursts (one per message). Render only the
    // final value; the badge is decorative and a 200 ms delay is invisible.
    _pendingCount = count;
    if (_renderTimer) return;
    _renderTimer = setTimeout(flushCount, RENDER_DELAY_MS);
    if (typeof _renderTimer.unref === 'function') _renderTimer.unref();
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

module.exports = { register, _private: { normalizeCount, parseTitleCount, RENDER_DELAY_MS } };
