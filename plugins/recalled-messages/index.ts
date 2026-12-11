'use strict';

const fs = require('fs');
const path = require('path');
const { createStore } = require('../advanced-settings/store');
const { STORAGE_KEY } = require('./log');

const MAIN_PAGE = /\/pc-dist\/index\.html(?:[?#]|$)/;

interface RecallContents {
    isDestroyed(): boolean;
    getURL(): string;
    executeJavaScript(source: string, userGesture?: boolean): Promise<unknown>;
    session: { flushStorageData(): void };
    on(event: string, listener: () => void): unknown;
}

interface RecallWindow {
    webContents: RecallContents;
    on(
        event: 'page-title-updated',
        listener: (event: { preventDefault(): void }, title: string) => void,
    ): unknown;
}

interface RecallApp {
    getPath(name: 'userData'): string;
    on(
        event: 'browser-window-created',
        listener: (event: unknown, win: RecallWindow) => void,
    ): unknown;
}

interface RecallBrowserWindow {
    getAllWindows(): RecallWindow[];
}

interface RecallAdvancedSettings {
    assertSender(event: unknown): void;
}

interface RecallContext {
    app: RecallApp;
    ipcMain: {
        handle(channel: string, listener: (event: unknown, enabled: unknown) => unknown): unknown;
    };
    BrowserWindow: RecallBrowserWindow;
    advancedSettings: RecallAdvancedSettings;
}

function register({ app, ipcMain, BrowserWindow, advancedSettings }: RecallContext) {
    const store = createStore(app.getPath('userData'));
    let enableScript: string | null = null;

    // Most profiles keep this feature off. Build the 26 KB page script only
    // when a window actually has to enable it, not on every startup.
    function getEnableScript(): string {
        if (enableScript !== null) return enableScript;
        const localeMessages = JSON.stringify(require('./locale.json').messages);
        const localeScript = 'window.__zaloLinuxRecalledMessages = ' + localeMessages + ';\n';
        enableScript =
            localeScript +
            ['log.js', 'renderer.js']
                .map((name) => fs.readFileSync(path.join(__dirname, name), 'utf8'))
                .join('\n;\n');
        return enableScript;
    }
    // Turning the feature off also deletes what it kept.
    const disableScript = `(function () {
    if (window.__zaloLinuxRecalled) window.__zaloLinuxRecalled.stop();
    else window.localStorage.removeItem(${JSON.stringify(STORAGE_KEY)});
  })();`;

    // Chromium commits localStorage a few seconds late; flush so a deletion
    // survives an immediate SIGTERM (logout, shutdown).
    function flush(contents: RecallContents): void {
        if (contents.isDestroyed()) return;
        try {
            contents.session.flushStorageData();
        } catch (error) {
            console.error('[recalled-messages] Cannot flush storage:', (error as Error).message);
        }
    }

    function apply(contents: RecallContents, enabled: boolean): void {
        if (contents.isDestroyed() || !MAIN_PAGE.test(contents.getURL())) return;
        contents
            .executeJavaScript(enabled ? getEnableScript() : disableScript, true)
            .then(() => {
                if (!enabled) flush(contents);
            })
            .catch((error) => {
                console.error(
                    '[recalled-messages] Cannot apply setting:',
                    (error as Error).message,
                );
            });
    }

    app.on('browser-window-created', (_event: unknown, win: RecallWindow) => {
        win.webContents.on('dom-ready', () => apply(win.webContents, store.read().keepRecalled));
        win.on('page-title-updated', (event: { preventDefault(): void }, title: string) => {
            if (title !== 'LINUX_RECALLED_FLUSH' || !MAIN_PAGE.test(win.webContents.getURL()))
                return;
            event.preventDefault();
            flush(win.webContents);
        });
    });

    function setKeepRecalled(enabled: unknown) {
        if (typeof enabled !== 'boolean') throw new Error('Invalid recalled-messages value.');
        const settings = store.setKeepRecalled(enabled);
        for (const win of BrowserWindow.getAllWindows())
            apply(win.webContents, settings.keepRecalled);
        if (!settings.keepRecalled) enableScript = null;
        return settings;
    }

    ipcMain.handle('linux-settings:set-keep-recalled', (event: unknown, enabled: unknown) => {
        advancedSettings.assertSender(event);
        return setKeepRecalled(enabled);
    });
    return { setKeepRecalled };
}

module.exports = { register };
