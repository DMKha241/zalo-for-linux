'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const {
    createStore,
    AUDIO_EXTENSIONS,
    defaultSoundUrl,
    ERROR_CODES,
    createError,
} = require('./store');

interface AdvancedContents {
    getURL(): string;
    executeJavaScript(source: string, userGesture?: boolean): Promise<unknown>;
    on(event: string, listener: () => void): unknown;
    mainFrame: unknown;
}

interface AdvancedEvent {
    sender: AdvancedContents;
    senderFrame: unknown;
}

interface AdvancedWindow {
    isDestroyed(): boolean;
    webContents: AdvancedContents;
    on(event: string, listener: (...args: never[]) => void): unknown;
}

interface AdvancedApp {
    getPath(name: 'userData'): string;
    getAppPath?(): string;
    on(
        event: 'browser-window-created',
        listener: (event: unknown, win: AdvancedWindow) => void,
    ): unknown;
}

interface AdvancedDialog {
    showOpenDialog(
        window: unknown,
        options: Record<string, unknown>,
    ): Promise<{ canceled: boolean; filePaths: string[] }>;
}

interface AdvancedDevMode {
    getStatus(): Record<string, unknown>;
    setEnabled(enabled: unknown): unknown;
}

interface AdvancedIpcMain {
    handle(
        channel: string,
        listener: (event: AdvancedEvent, ...args: unknown[]) => unknown,
    ): unknown;
}

interface AdvancedContext {
    app: AdvancedApp;
    ipcMain?: AdvancedIpcMain;
    dialog: AdvancedDialog;
    devMode: AdvancedDevMode;
    appDir?: string;
}

function register({ app, ipcMain, dialog, devMode, appDir }: AdvancedContext) {
    const store = createStore(app.getPath('userData'));
    if (
        !devMode ||
        typeof devMode.getStatus !== 'function' ||
        typeof devMode.setEnabled !== 'function'
    ) {
        throw new Error('Advanced Settings requires the Dev Mode plugin.');
    }
    let mainWindow: AdvancedWindow | null = null;
    let currentLocale: 'vi' | 'en' = 'vi';
    let setKeepRecalledHandler: ((enabled: unknown) => unknown) | null = null;
    let userscriptsHandler: ((method: string, args: unknown[]) => unknown) | null = null;

    function getWindow() {
        return mainWindow;
    }

    function assertSender(event: AdvancedEvent): void {
        if (
            !mainWindow ||
            mainWindow.isDestroyed() ||
            !isZaloPageUrl(mainWindow.webContents.getURL()) ||
            event.sender !== mainWindow.webContents ||
            event.senderFrame !== event.sender.mainFrame
        ) {
            throw new Error('Settings request was rejected.');
        }
    }

    function assertManagerSender(event: AdvancedEvent): void {
        assertSender(event);
    }

    const devicePrefsPath = path.join(app.getPath('userData'), 'zcall-devices.json');
    function readDeviceBackends() {
        try {
            const saved = JSON.parse(fs.readFileSync(devicePrefsPath, 'utf8')) as Record<
                string,
                unknown
            >;
            const camera = saved.cameraBackend;
            const audio = saved.audioBackend;
            return {
                cameraBackend:
                    typeof camera === 'string' &&
                    ['auto', 'v4l2', 'pipewire', 'portal'].includes(camera)
                        ? camera
                        : 'auto',
                audioBackend:
                    typeof audio === 'string' && ['auto', 'pulse', 'pipewire'].includes(audio)
                        ? audio
                        : 'auto',
            };
        } catch {
            return { cameraBackend: 'auto', audioBackend: 'auto' };
        }
    }

    function saveDeviceBackends(cameraBackend: unknown, audioBackend: unknown) {
        if (
            typeof cameraBackend !== 'string' ||
            typeof audioBackend !== 'string' ||
            !['auto', 'v4l2', 'pipewire', 'portal'].includes(cameraBackend) ||
            !['auto', 'pulse', 'pipewire'].includes(audioBackend)
        ) {
            throw createError(ERROR_CODES.INVALID_VALUE);
        }
        fs.mkdirSync(path.dirname(devicePrefsPath), { recursive: true });
        let current: Record<string, unknown> = {};
        try {
            const saved = JSON.parse(fs.readFileSync(devicePrefsPath, 'utf8')) as Record<
                string,
                unknown
            >;
            if (saved && typeof saved === 'object' && !Array.isArray(saved)) current = saved;
        } catch {
            /* A missing or malformed preference file uses defaults. */
        }
        const next = { ...current, cameraBackend, audioBackend };
        const temporary = devicePrefsPath + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
        fs.renameSync(temporary, devicePrefsPath);
        return { cameraBackend, audioBackend };
    }

    function dispatchRpc(method: string, args: unknown[]): unknown {
        switch (method) {
            case 'get':
                return {
                    ...store.read(),
                    ...devMode.getStatus(),
                    ...readDeviceBackends(),
                    locale: currentLocale,
                };
            case 'saveDeviceBackends':
                return saveDeviceBackends(args[0], args[1]);
            case 'saveSound':
                return store.save(args[0], args[1]);
            case 'saveScreenshotDelay':
                return store.saveScreenshotDelay(args[0], args[1]);
            case 'setKeepRecalled':
                if (typeof setKeepRecalledHandler !== 'function')
                    throw new Error('Recalled messages handler unavailable');
                return setKeepRecalledHandler(args[0]);
            case 'setDevMode':
                if (typeof args[0] !== 'boolean')
                    throw createError(ERROR_CODES.INVALID_DEV_MODE_VALUE);
                return devMode.setEnabled(args[0]);
            case 'userscripts:list':
            case 'userscripts:save':
            case 'userscripts:remove':
            case 'userscripts:toggle':
            case 'userscripts:import-file':
                if (typeof userscriptsHandler !== 'function')
                    throw new Error('Userscripts manager unavailable.');
                return userscriptsHandler(method, args);
            case 'pickSound':
                return pickSound(args[0] as string);
            case 'previewSound': {
                store.validateKind(args[0]);
                const validated = store.validatePath(args[1]);
                return validated ? pathToFileURL(validated).href : defaultSoundUrl(args[0]);
            }
            default:
                throw new Error('Unknown Advanced Settings request.');
        }
    }

    if (ipcMain && typeof ipcMain.handle === 'function') {
        ipcMain.handle('linux-settings:get', (event: AdvancedEvent) => {
            assertSender(event);
            return dispatchRpc('get', []);
        });
        const channels = {
            'linux-settings:save-sound': 'saveSound',
            'linux-settings:save-screenshot-delay': 'saveScreenshotDelay',
            'linux-settings:set-dev-mode': 'setDevMode',
            'linux-settings:pick-sound': 'pickSound',
            'linux-settings:preview-sound': 'previewSound',
        };
        for (const [channel, method] of Object.entries(channels)) {
            ipcMain.handle(channel, (event: AdvancedEvent, ...args: unknown[]) => {
                assertSender(event);
                return dispatchRpc(method, args);
            });
        }
    }

    async function pickSound(kind: string): Promise<string | null> {
        store.validateKind(kind);
        const result = await dialog.showOpenDialog(mainWindow, {
            title: translate(kind === 'ringtone' ? 'chooseRingtone' : 'chooseRingback'),
            defaultPath: store.read()[kind] || undefined,
            properties: ['openFile'],
            filters: [{ name: translate('audioFiles'), extensions: AUDIO_EXTENSIONS }],
        });
        if (result.canceled || !result.filePaths[0]) return null;
        return store.validatePath(result.filePaths[0]);
    }

    function open() {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents
            .executeJavaScript(
                'window.__zaloAdvancedShowPanel && window.__zaloAdvancedShowPanel()',
                true,
            )
            .catch(() => {});
    }

    function closeEmbedded() {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents
            .executeJavaScript(
                'window.__zaloAdvancedHidePanel && window.__zaloAdvancedHidePanel()',
                true,
            )
            .catch(() => {});
    }

    let localeMessages: Record<string, { vi: string; en: string }> | null = null;
    let coreScript: string | null = null;
    let panelScript: string | null = null;
    let menuMessages: string | null = null;
    const panelInjected = new WeakSet<object>();

    function getLocaleMessages(): Record<string, { vi: string; en: string }> {
        if (localeMessages === null) localeMessages = require('./locale.json').messages;
        return localeMessages as Record<string, { vi: string; en: string }>;
    }

    // The early script only registers the Settings menu slot. The 47 KB panel
    // is read and injected when the user actually opens Settings.
    function getMenuMessages(): string {
        if (menuMessages === null) {
            menuMessages = JSON.stringify({
                ...getLocaleMessages(),
                ...require('../userscripts/locale.json').messages,
            });
        }
        return menuMessages;
    }

    function getCorePayload(): string {
        if (coreScript === null) {
            coreScript = fs.readFileSync(path.join(__dirname, 'inject-menu-core.js'), 'utf8');
        }
        // The early slot only needs its title; the full locale/userscripts
        // dictionary is added with the panel on first Settings open.
        const entry = getLocaleMessages()['advanced-settings.menu.open'];
        const coreMessages = JSON.stringify({ 'advanced-settings.menu.open': entry });
        return 'window.__zaloAdvancedSettingsMessages = ' + coreMessages + ';\n' + coreScript;
    }

    function getPanelPayload(): string {
        if (panelScript === null) {
            panelScript = fs.readFileSync(path.join(__dirname, 'inject-menu.js'), 'utf8');
        }
        const script = panelScript as string;
        panelScript = null;
        return 'window.__zaloAdvancedSettingsMessages = ' + getMenuMessages() + ';\n' + script;
    }

    const translate = (key: string): string => {
        const entry = getLocaleMessages()['advanced-settings.' + key];
        return entry ? entry[currentLocale] : key;
    };
    const zaloAppDir =
        appDir ||
        path.join(
            typeof app.getAppPath === 'function'
                ? app.getAppPath()
                : path.resolve(__dirname, '..', '..', '..'),
            'app',
        );
    const allowedZaloPages = new Set(
        ['index.html', 'child.html'].map((file) => path.resolve(zaloAppDir, 'pc-dist', file)),
    );
    const isZaloPageUrl = (url: string): boolean => {
        try {
            const parsed = new URL(url);
            return (
                parsed.protocol === 'file:' &&
                !parsed.host &&
                allowedZaloPages.has(path.resolve(fileURLToPath(parsed)))
            );
        } catch (_) {
            return false;
        }
    };
    function injectCore(win: AdvancedWindow): void {
        if (win.isDestroyed()) return;
        let payload;
        try {
            payload = getCorePayload();
        } catch (error) {
            console.error('[advanced-settings] Cannot read menu core:', (error as Error).message);
            return;
        }
        win.webContents.executeJavaScript(payload, true).catch((error: unknown) => {
            console.error('[advanced-settings] Cannot inject menu core:', (error as Error).message);
        });
    }

    function injectPanel(win: AdvancedWindow): void {
        if (win.isDestroyed() || panelInjected.has(win.webContents)) return;
        let payload;
        try {
            payload = getPanelPayload();
        } catch (error) {
            console.error('[advanced-settings] Cannot read menu panel:', (error as Error).message);
            return;
        }
        panelInjected.add(win.webContents);
        win.webContents.executeJavaScript(payload, true).catch((error: unknown) => {
            panelInjected.delete(win.webContents);
            console.error(
                '[advanced-settings] Cannot inject menu panel:',
                (error as Error).message,
            );
        });
    }

    app.on('browser-window-created', (_event: unknown, win: AdvancedWindow) => {
        const isZaloPage = () => isZaloPageUrl(win.webContents.getURL());
        win.on('page-title-updated', (event: { preventDefault(): void }, title: string) => {
            if (!isZaloPage()) return;
            if (title === 'LINUX_ADVANCED_SETTINGS_TRIGGER') {
                event.preventDefault();
                mainWindow = win;
                open();
                return;
            }
            if (title === 'LINUX_ADVANCED_SETTINGS_CLOSE' && mainWindow === win) {
                event.preventDefault();
                closeEmbedded();
                return;
            }
            if (
                title === 'LINUX_ADVANCED_SETTINGS_LOAD_PANEL' &&
                isZaloPageUrl(win.webContents.getURL())
            ) {
                event.preventDefault();
                injectPanel(win);
                return;
            }
            if (title.startsWith('LINUX_ADVANCED_SETTINGS_RPC:') && mainWindow === win) {
                event.preventDefault();
                const id = title.slice('LINUX_ADVANCED_SETTINGS_RPC:'.length);
                if (!/^\d+$/.test(id)) return;
                const takeRequest =
                    'window.__zaloAdvancedTakeRequest && window.__zaloAdvancedTakeRequest(' +
                    JSON.stringify(id) +
                    ')';
                Promise.resolve()
                    .then(() => win.webContents.executeJavaScript(takeRequest, true))
                    .then(
                        (value: unknown) => {
                            const request = value as {
                                id?: string;
                                method?: string;
                                args?: unknown[];
                            } | null;
                            if (
                                !request ||
                                request.id !== id ||
                                typeof request.method !== 'string' ||
                                !Array.isArray(request.args)
                            ) {
                                return {
                                    id,
                                    error: {
                                        message: 'Invalid or expired Advanced Settings request.',
                                        code: 'ADVANCED_SETTINGS_INVALID_REQUEST',
                                    },
                                };
                            }
                            return Promise.resolve()
                                .then(() =>
                                    dispatchRpc(
                                        request.method as string,
                                        request.args as unknown[],
                                    ),
                                )
                                .then(
                                    (result) => ({ id, result }),
                                    (error: unknown) => ({
                                        id,
                                        error: {
                                            message: String((error as Error)?.message || error),
                                            code: (error as { code?: string })?.code || null,
                                        },
                                    }),
                                );
                        },
                        (error: unknown) => ({
                            id,
                            error: {
                                message: String((error as Error)?.message || error),
                                code: (error as { code?: string })?.code || null,
                            },
                        }),
                    )
                    .then((response: unknown) => {
                        if (win.isDestroyed()) return;
                        win.webContents
                            .executeJavaScript(
                                'window.__zaloAdvancedReceive && window.__zaloAdvancedReceive(' +
                                    JSON.stringify(response) +
                                    ')',
                                true,
                            )
                            .catch(() => {});
                    });
                return;
            }
        });
        win.on('closed', () => {
            if (mainWindow !== win) return;
            closeEmbedded();
            mainWindow = null;
        });
        win.webContents.on('dom-ready', () => {
            const url = win.webContents.getURL();
            if (!isZaloPageUrl(url)) return;
            if (
                path.resolve(fileURLToPath(url)) ===
                    path.resolve(zaloAppDir, 'pc-dist', 'index.html') ||
                !mainWindow ||
                mainWindow.isDestroyed()
            )
                mainWindow = win;
            panelInjected.delete(win.webContents);
            injectCore(win);
        });
    });

    function setLocale(locale: string): boolean {
        if (locale !== 'vi' && locale !== 'en') return false;
        currentLocale = locale;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents
                .executeJavaScript(
                    'window.__zaloAdvancedSetLocale && window.__zaloAdvancedSetLocale(' +
                        JSON.stringify(locale) +
                        ')',
                    true,
                )
                .catch(() => {});
        }
        return true;
    }

    return {
        getWindow,
        getLocale: () => currentLocale,
        assertSender,
        assertManagerSender,
        store,
        setLocale,
        setKeepRecalledHandler: (handler: (enabled: unknown) => unknown) => {
            setKeepRecalledHandler = handler;
        },
        setUserscriptsHandler: (handler: (method: string, args: unknown[]) => unknown) => {
            userscriptsHandler = handler;
        },
        onLanguageUpdateRequest: (request: unknown) => {
            const update = request as { type?: unknown; locale?: unknown } | null;
            return (
                !!update &&
                update.type === 'LANGUAGE_UPDATE_REQUEST' &&
                typeof update.locale === 'string' &&
                setLocale(update.locale)
            );
        },
    };
}

module.exports = { register };
