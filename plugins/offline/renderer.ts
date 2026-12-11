'use strict';

// Kept independent of webpack module names so the state machine can be tested
// without starting Electron or accessing a real account.
interface CachedLoginInfo {
    config?: { uid?: unknown; current_time?: number };
    requestStartTime?: number;
}

interface CachedOfflineRecord {
    version?: number;
    clientId?: string;
    info?: CachedLoginInfo | null;
}

interface OfflineStorage {
    read(): Promise<unknown>;
    write(record: unknown): Promise<unknown>;
    clear(): Promise<unknown>;
    refresh(): Promise<unknown>;
}

interface OfflineSettings {
    clientId: string;
    userId?: unknown;
    onOffline(): void;
}

interface OfflineEnvironment {
    storage: OfflineStorage;
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(timer: unknown): void;
    reportActive?(active: boolean): void;
    showStatus(status: string): void;
    reload(): Promise<unknown>;
    now(): number;
    isOnline(): boolean;
    onOnline(callback: () => void): void;
    onUnload(callback: () => void): void;
}

function createOfflineController(env: OfflineEnvironment) {
    const { storage, setTimeout, clearTimeout } = env;
    const reportActive =
        typeof env.reportActive === 'function' ? env.reportActive : (_active: boolean) => {};
    function setReportedActive(active: boolean): void {
        try {
            reportActive(active);
        } catch (error) {
            console.warn('[offline] Failed to report Offline state:', error);
        }
    }
    let offline = false;
    let stopped = false;
    let ready = false;
    let recovered = false;
    let refreshing = false;
    let generation = 0;
    let retryTimer: unknown = null;
    let request: (() => Promise<unknown>) | null = null;
    let inFlight: Promise<unknown> | null = null;
    let options: OfflineSettings | null = null;

    function networkError(error: unknown): boolean {
        // An authentication/server response must never be replaced by old credentials.
        const failure = error as {
            data?: { error_code?: unknown };
            error_code?: unknown;
            code?: unknown;
            status?: number;
        } | null;
        if (
            failure &&
            ((failure.data && failure.data.error_code != null) || failure.error_code != null)
        )
            return false;
        const code = (failure && failure.code) || error;
        return (
            [
                'ERR_NO_NETWORK',
                'ERR_INTERNET_DISCONNECTED',
                'ERR_NAME_NOT_RESOLVED',
                'ERR_CONNECTION_TIMED_OUT',
                'ERR_CONNECTION_TIMED_OUT_SENT',
                'ERR_CONNECTION_RESET',
                'ERR_CONNECTION_REFUSED',
                'ERR_NETWORK_CHANGED',
                'OFFLINE_STARTUP_TIMEOUT',
            ].includes(code as string) || !!(failure && failure.status === 0)
        );
    }

    function sessionRejected(error: unknown): boolean {
        const failure = error as {
            data?: { error_code?: unknown };
            error_code?: unknown;
            code?: unknown;
        } | null;
        const code =
            failure &&
            ((failure.data && failure.data.error_code) || failure.error_code || failure.code);
        // Zalo's ERR_SESSION_TIMEOUT, ERR_KICK_OUT and invalid-account responses.
        return [102, 600, 210, 212].includes(code as number);
    }

    function schedule() {
        clearTimeout(retryTimer);
        if (offline && !stopped && !recovered) retryTimer = setTimeout(retry, 10000);
    }

    function finishRecovery() {
        if (recovered && ready && !stopped && !refreshing) {
            refreshing = true;
            clearTimeout(retryTimer);
            env.showStatus('reconnecting');
            Promise.resolve()
                .then(() => env.reload())
                .then((started) => {
                    if (started === false) throw new Error('Reload did not start');
                })
                .catch(() => {
                    if (stopped) return;
                    recovered = false;
                    env.showStatus('retrying');
                    schedule();
                })
                .finally(() => {
                    refreshing = false;
                });
        }
    }

    async function onlineRequest() {
        if (inFlight) return inFlight;
        const current = generation;
        let deadline: unknown;
        // Some upstream requests wait in the network queue indefinitely. Bound the
        // attempt as well as startup so reconnect polling can make progress.
        inFlight = Promise.race([
            Promise.resolve().then(request),
            new Promise((_, reject) => {
                deadline = setTimeout(() => reject({ code: 'OFFLINE_STARTUP_TIMEOUT' }), 15000);
            }),
        ])
            .then(async (info) => {
                if (current !== generation || stopped) throw { code: 'OFFLINE_CANCELLED' };
                const record = info as { config?: { uid?: unknown } } | null | undefined;
                if (!record || !record.config || !record.config.uid)
                    throw new Error('Invalid login information');
                await storage
                    .write({ version: 1, clientId: options ? options.clientId : '', info })
                    .catch(() => false);
                if (current !== generation || stopped) throw { code: 'OFFLINE_CANCELLED' };
                if (offline) {
                    recovered = true;
                    finishRecovery();
                }
                return info;
            })
            .catch(async (error) => {
                if (current === generation && !stopped && sessionRejected(error)) {
                    await invalidate();
                    if (offline) env.reload(); // Let the normal login flow handle a rejected session.
                }
                throw error;
            })
            .finally(() => {
                clearTimeout(deadline);
                inFlight = null;
            });
        return inFlight;
    }

    async function retry(): Promise<void> {
        if (!offline || stopped || recovered) return;
        try {
            await onlineRequest();
        } catch (_) {
            /* Keep local history available. */
        }
        schedule();
    }

    async function invalidate(): Promise<void> {
        stopped = true;
        generation++;
        clearTimeout(retryTimer);
        setReportedActive(false);
        await storage.clear().catch(() => {});
    }

    async function fetchLoginInfo(
        makeRequest: () => Promise<unknown>,
        settings: OfflineSettings,
    ): Promise<unknown> {
        request = makeRequest;
        options = settings;
        offline = false;
        setReportedActive(false);
        const current = generation;
        // Online startup must not wait for IPC, cookie-key derivation or disk
        // decryption; only read the cache when already offline or after a
        // network failure needs the fallback.
        const readCache = () =>
            storage.read().catch(() => null) as Promise<CachedOfflineRecord | null>;
        const cachedPromise = env.isOnline() ? null : readCache();
        if (env.isOnline()) {
            let timeout: unknown;
            try {
                return await Promise.race([
                    onlineRequest(),
                    new Promise((_, reject) => {
                        timeout = setTimeout(
                            () => reject({ code: 'OFFLINE_STARTUP_TIMEOUT' }),
                            8000,
                        );
                    }),
                ]);
            } catch (error) {
                if (!networkError(error) || stopped) throw error;
            } finally {
                clearTimeout(timeout);
            }
        }
        let cached = cachedPromise ? await cachedPromise : await readCache();
        if (
            !cached ||
            cached.version !== 1 ||
            cached.clientId !== settings.clientId ||
            !settings.userId ||
            !cached.info ||
            !cached.info.config ||
            String(cached.info.config.uid) !== String(settings.userId)
        )
            cached = null;
        if (current !== generation || stopped) throw { code: 'OFFLINE_CANCELLED' };
        if (!cached) return onlineRequest();
        offline = true;
        setReportedActive(true);
        settings.onOffline();
        env.showStatus('offline');
        schedule();
        // Keep the server clock offset, rather than setting the clock back to the
        // time of the previous login. The original object remains untouched on disk.
        const info = JSON.parse(JSON.stringify(cached.info)) as {
            config: { current_time: number };
            requestStartTime: number;
        };
        const now = env.now();
        info.config.current_time += (now - info.requestStartTime) / 1000;
        info.requestStartTime = now;
        return info;
    }

    env.onOnline(() => {
        clearTimeout(retryTimer);
        retry();
    });
    env.onUnload(() => {
        stopped = true;
        generation++;
        clearTimeout(retryTimer);
        setReportedActive(false);
    });
    return {
        fetchLoginInfo,
        invalidate,
        get active() {
            return offline;
        },
        markReady() {
            ready = true;
            finishRecovery();
        },
    };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createOfflineController };
if (
    typeof window !== 'undefined' &&
    window.__zaloOfflineBridge &&
    typeof window.__zaloOfflineBridge.request === 'function'
) {
    const bridge = window.__zaloOfflineBridge;
    const localeMessages = window.__zaloLinuxOfflineMessages || {};
    let currentLocale: 'vi' | 'en' | null = null;
    let currentStatus: string | null = null;
    let statusBadge: HTMLDivElement | null = null;
    let unregisterLanguage: (() => void) | null = null;

    function renderStatus() {
        if (!currentStatus || !currentLocale) return;
        const entry = localeMessages['offline.status.' + currentStatus];
        const message = entry && entry[currentLocale];
        if (typeof message !== 'string') return;
        if (!statusBadge) {
            statusBadge = document.createElement('div');
            statusBadge.id = 'linux-offline-status';
            statusBadge.setAttribute('role', 'status');
            statusBadge.style.cssText =
                'position:fixed;bottom:12px;left:80px;z-index:99999;padding:8px 12px;' +
                'border-radius:6px;background:#263445;color:white;font:13px sans-serif;pointer-events:none';
            document.body.appendChild(statusBadge);
        }
        statusBadge.textContent = message;
    }

    function onLanguageUpdateRequest(request: unknown): void {
        const update = request as { type?: unknown; locale?: unknown } | null;
        if (
            !update ||
            update.type !== 'LANGUAGE_UPDATE_REQUEST' ||
            (update.locale !== 'vi' && update.locale !== 'en')
        )
            return;
        currentLocale = update.locale;
        renderStatus();
    }

    function startLanguageSupport() {
        const api = window.ZaloLanguage;
        if (!api || typeof api.registerPlugin !== 'function') return false;
        unregisterLanguage = api.registerPlugin({
            id: 'offline',
            onLanguageUpdateRequest,
        });
        return true;
    }

    function onLanguageReady() {
        if (startLanguageSupport())
            window.removeEventListener('zalo-language:ready', onLanguageReady);
    }

    if (!startLanguageSupport()) window.addEventListener('zalo-language:ready', onLanguageReady);
    window.addEventListener(
        'pagehide',
        () => {
            window.removeEventListener('zalo-language:ready', onLanguageReady);
            if (typeof unregisterLanguage === 'function') {
                unregisterLanguage();
                unregisterLanguage = null;
            }
        },
        { once: true },
    );

    const storage = Object.freeze({
        read: () => bridge.request('read'),
        write: (record: unknown) => bridge.request('write', record),
        clear: () => bridge.request('clear'),
        refresh: () => bridge.request('refresh'),
    });

    window.__zaloOffline = createOfflineController({
        storage,
        reportActive: (active: boolean) => {
            if (typeof bridge.reportActive === 'function') bridge.reportActive(active);
        },
        setTimeout: (callback: () => void, delayMs: number) => window.setTimeout(callback, delayMs),
        clearTimeout: (timer: unknown) => window.clearTimeout(timer as number),
        now: Date.now,
        isOnline: () => navigator.onLine,
        reload: () => storage.refresh(),
        onOnline: (callback: () => void) => window.addEventListener('online', callback),
        onUnload: (callback: () => void) => window.addEventListener('beforeunload', callback),
        showStatus(status: string) {
            currentStatus = status;
            renderStatus();
        },
    });
}
