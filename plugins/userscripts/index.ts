'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const MAX_SCRIPT_SIZE = 2 * 1024 * 1024;
const MAX_INJECT_BYTES = 1024 * 1024;
const ERROR_CODES = Object.freeze({
    EMPTY_SCRIPT: 'USERSCRIPTS_EMPTY_SCRIPT',
    SCRIPT_TOO_LARGE: 'USERSCRIPTS_SCRIPT_TOO_LARGE',
    NAME_TOO_LONG: 'USERSCRIPTS_NAME_TOO_LONG',
    SCRIPT_NOT_FOUND: 'USERSCRIPTS_SCRIPT_NOT_FOUND',
});
interface CodedError extends Error {
    code: string;
}

function createError(code: string): CodedError {
    const error = new Error(code) as CodedError;
    error.code = code;
    return error;
}
interface UserscriptMetadata {
    [key: string]: string | string[] | undefined;
}

interface StoredScript {
    id: string;
    name: string;
    description: string;
    version: string;
    enabled: boolean;
    code: string;
    metadata: UserscriptMetadata;
    createdAt: string;
    updatedAt: string;
}

interface UserscriptInput {
    id?: unknown;
    name?: unknown;
    code?: unknown;
    enabled?: unknown;
    description?: unknown;
    version?: unknown;
}

interface UserscriptSettings {
    assertManagerSender(event: unknown): void;
    setUserscriptsHandler(handler: (method: string, args: unknown[]) => unknown): void;
    getWindow(): unknown;
    getLocale(): string;
}

interface UserscriptDialog {
    showOpenDialog(
        window: unknown,
        options: Record<string, unknown>,
    ): Promise<{ canceled: boolean; filePaths: string[] }>;
}

interface UserscriptContents {
    isDestroyed(): boolean;
    getURL(): string;
    executeJavaScript(source: string, userGesture?: boolean): Promise<unknown>;
    on(event: string, listener: () => void): unknown;
}

interface UserscriptWindow {
    isDestroyed(): boolean;
    webContents: UserscriptContents;
}

interface UserscriptIpcMain {
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): unknown;
}

const localeMessages = require('./locale.json').messages as Record<
    string,
    { vi: string; en: string }
>;
const translate = (key: string, locale: string): string => {
    const entry = localeMessages['userscripts.' + key];
    return entry ? entry[locale === 'en' ? 'en' : 'vi'] : key;
};
const IPC = {
    list: 'userscripts:list',
    save: 'userscripts:save',
    remove: 'userscripts:remove',
    toggle: 'userscripts:toggle',
    importFile: 'userscripts:import-file',
};

let advancedSettings: UserscriptSettings | null = null;
let storePath = '';
let injectedDialog: UserscriptDialog | null = null;
let allowedZaloPages = new Set<string>();

// readScripts() is called on every dom-ready; stat first and reuse the parsed
// store while the file is unchanged. Mutation handlers keep using the
// uncached read so a failed write can never leave stale objects behind.
let scriptCache: { path: string; mtimeMs: number; size: number; scripts: StoredScript[] } = {
    path: '',
    mtimeMs: 0,
    size: -1,
    scripts: [],
};

function readCachedScripts() {
    let stat;
    try {
        stat = fs.statSync(storePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    if (
        scriptCache.path === storePath &&
        scriptCache.mtimeMs === stat.mtimeMs &&
        scriptCache.size === stat.size
    ) {
        return scriptCache.scripts;
    }
    const scripts = readScripts();
    scriptCache = { path: storePath, mtimeMs: stat.mtimeMs, size: stat.size, scripts };
    return scripts;
}

function parseMetadata(code: unknown): UserscriptMetadata {
    const metadata: UserscriptMetadata = {};
    const block = String(code).match(/\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/i);
    if (!block) return metadata;

    const lines = block[1].split(/\r?\n/);
    for (const line of lines) {
        const match = line.match(/^\s*\/\/\s*@([\w:-]+)\s+(.+?)\s*$/);
        if (!match) continue;
        const key = match[1].toLowerCase();
        const value = match[2];
        if (metadata[key] === undefined) metadata[key] = value;
        else if (Array.isArray(metadata[key])) metadata[key].push(value);
        else metadata[key] = [metadata[key], value];
    }
    return metadata;
}

function metadataValues(metadata: UserscriptMetadata, key: string): string[] {
    if (metadata[key] === undefined) return [];
    return Array.isArray(metadata[key]) ? metadata[key] : [metadata[key]];
}

function firstMetadataValue(metadata: UserscriptMetadata, key: string): string {
    return metadataValues(metadata, key)[0] || '';
}

function normalizeScript(input: UserscriptInput, existing: StoredScript | null): StoredScript {
    const code = typeof input.code === 'string' ? input.code : '';
    if (!code.trim()) throw createError(ERROR_CODES.EMPTY_SCRIPT);
    if (Buffer.byteLength(code, 'utf8') > MAX_SCRIPT_SIZE) {
        throw createError(ERROR_CODES.SCRIPT_TOO_LARGE);
    }

    const metadata = parseMetadata(code);
    const suppliedName = typeof input.name === 'string' ? input.name.trim() : '';
    const name =
        suppliedName ||
        firstMetadataValue(metadata, 'name') ||
        (existing && existing.name) ||
        'Untitled userscript';
    if (name.length > 160) throw createError(ERROR_CODES.NAME_TOO_LONG);

    return {
        id: existing ? existing.id : crypto.randomBytes(16).toString('hex'),
        name,
        description: firstMetadataValue(metadata, 'description'),
        version: firstMetadataValue(metadata, 'version'),
        enabled:
            typeof input.enabled === 'boolean' ? input.enabled : existing ? existing.enabled : true,
        code,
        metadata,
        createdAt: existing ? existing.createdAt : new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
}

function readScripts(): StoredScript[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        console.error('Cannot read userscripts:', error);
        throw new Error('Cannot read Userscripts store; refusing to overwrite it.');
    }
    const store = parsed as { scripts?: unknown; version?: unknown } | null;
    if (
        !store ||
        !Array.isArray(store.scripts) ||
        store.scripts.some((value: unknown) => {
            const script = value as Record<string, unknown> | null;
            return (
                !script ||
                typeof script !== 'object' ||
                Array.isArray(script) ||
                typeof script.id !== 'string' ||
                typeof script.name !== 'string' ||
                typeof script.code !== 'string' ||
                typeof script.enabled !== 'boolean'
            );
        })
    ) {
        throw new Error('Invalid Userscripts store; refusing to overwrite it.');
    }
    if (store.version !== undefined && store.version !== 1) {
        throw new Error('Unsupported Userscripts store version; refusing to overwrite it.');
    }
    return store.scripts as StoredScript[];
}

async function writeScripts(scripts: StoredScript[]): Promise<void> {
    await fs.promises.mkdir(path.dirname(storePath), { recursive: true });
    const temporaryPath =
        storePath + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    let handle;
    let failure = null;
    try {
        handle = await fs.promises.open(temporaryPath, 'wx', 0o600);
        await handle.chmod(0o600);
        // The store is machine-managed data, not a hand-edited config file. Compact
        // JSON cuts disk I/O for large source files; async writes keep Electron's
        // main event loop responsive while the durable atomic replacement finishes.
        await handle.writeFile(JSON.stringify({ version: 1, scripts }), 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await fs.promises.rename(temporaryPath, storePath);
        try {
            const stat = fs.statSync(storePath);
            scriptCache = {
                path: storePath,
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                scripts,
            };
        } catch {
            scriptCache = { path: '', mtimeMs: 0, size: -1, scripts: [] };
        }
    } catch (error) {
        failure = error;
    }
    if (handle) await handle.close();
    try {
        await fs.promises.unlink(temporaryPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (failure) throw failure;
}

interface PublicScript {
    id: string;
    name: string;
    description: string;
    version: string;
    enabled: boolean;
    code?: string;
    createdAt: string;
    updatedAt: string;
}

function publicScript(script: StoredScript): PublicScript {
    return {
        id: script.id,
        name: script.name,
        description: script.description,
        version: script.version,
        enabled: script.enabled,
        code: script.code,
        createdAt: script.createdAt,
        updatedAt: script.updatedAt,
    };
}

function assertManagerSender(event: unknown): void {
    advancedSettings?.assertManagerSender(event);
}

function globToRegExp(glob: string): RegExp {
    const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp('^' + escaped + '$');
}

function scriptMatches(script: StoredScript, realUrl: string): boolean {
    const metadata = script.metadata || parseMetadata(script.code);
    // Desktop Zalo is loaded from a local file. This alias lets normal Zalo-web
    // @match rules work for imported Tampermonkey scripts.
    const urls = [realUrl, 'https://chat.zalo.me/'];
    const includes = [...metadataValues(metadata, 'match'), ...metadataValues(metadata, 'include')];
    const excludes = [
        ...metadataValues(metadata, 'exclude-match'),
        ...metadataValues(metadata, 'exclude'),
    ];
    const test = (pattern: string): boolean => {
        try {
            if (pattern === '<all_urls>') return true;
            if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
                const lastSlash = pattern.lastIndexOf('/');
                const expression = new RegExp(
                    pattern.slice(1, lastSlash),
                    pattern.slice(lastSlash + 1),
                );
                return urls.some((url) => expression.test(url));
            }
            return urls.some((url) => globToRegExp(pattern).test(url));
        } catch (_) {
            return false;
        }
    };
    if (excludes.some(test)) return false;
    return includes.length === 0 || includes.some(test);
}

function isZaloPageUrl(url: string): boolean {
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
}

function buildExecution(script: StoredScript): string {
    const info = {
        script: {
            name: script.name,
            version: script.version || '',
            description: script.description || '',
        },
        scriptHandler: 'Zalo for Linux Userscripts',
        version: '1.0.0',
    };
    const namespace = 'zalux-userscript:' + script.id + ':';
    const sourceName = script.name.replace(/[^a-z0-9_.-]+/gi, '-').slice(0, 80) || script.id;

    return `(function () {
    const GM_info = ${JSON.stringify(info)};
    const unsafeWindow = window;
    const prefix = ${JSON.stringify(namespace)};
    const GM_getValue = (key, fallback) => {
      const value = localStorage.getItem(prefix + key);
      if (value === null) return fallback;
      try { return JSON.parse(value); } catch (_) { return fallback; }
    };
    const GM_setValue = (key, value) => localStorage.setItem(prefix + key, JSON.stringify(value));
    const GM_deleteValue = (key) => localStorage.removeItem(prefix + key);
    const GM_listValues = () => Object.keys(localStorage)
      .filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    const GM_addStyle = (css) => {
      const style = document.createElement('style');
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
      return style;
    };
    try {
      (function (GM_info, unsafeWindow, GM_getValue, GM_setValue, GM_deleteValue, GM_listValues, GM_addStyle) {
${script.code}
      })(GM_info, unsafeWindow, GM_getValue, GM_setValue, GM_deleteValue, GM_listValues, GM_addStyle);
    } catch (error) {
      console.error('[Userscript: ${sourceName}]', error);
    }
  })();\n//# sourceURL=userscript://${sourceName}.user.js`;
}

function runEnabledScripts(win: UserscriptWindow): void {
    if (!win || win.isDestroyed()) return;
    const url = win.webContents.getURL();
    if (!isZaloPageUrl(url)) return;

    let scripts;
    try {
        scripts = readCachedScripts();
    } catch (error) {
        console.error(
            '[Userscripts] Skipping script injection because the store is unavailable:',
            (error as Error).message,
        );
        return;
    }
    let injectedBytes = 0;
    for (const script of scripts) {
        if (!script.enabled || !scriptMatches(script, url)) continue;
        if (injectedBytes + script.code.length > MAX_INJECT_BYTES) {
            console.warn(
                '[Userscripts] Per-window injection limit reached; skipping remaining scripts.',
            );
            break;
        }
        injectedBytes += script.code.length;
        win.webContents.executeJavaScript(buildExecution(script), true).catch((error) => {
            console.error(`Userscript "${script.name}" failed:`, error);
        });
    }
}

function registerIpc(ipcMain: UserscriptIpcMain): void {
    ipcMain.handle(IPC.list, (event) => {
        assertManagerSender(event);
        return dispatch('userscripts:list', []);
    });
    ipcMain.handle(IPC.save, (event, input) => {
        assertManagerSender(event);
        return dispatch('userscripts:save', [input]);
    });
    ipcMain.handle(IPC.remove, (event, id) => {
        assertManagerSender(event);
        return dispatch('userscripts:remove', [id]);
    });
    ipcMain.handle(IPC.toggle, (event, id, enabled) => {
        assertManagerSender(event);
        return dispatch('userscripts:toggle', [id, enabled]);
    });
    ipcMain.handle(IPC.importFile, async (event) => {
        assertManagerSender(event);
        return dispatch('userscripts:import-file', []);
    });
}

function dispatch(method: string, args: unknown[]): unknown {
    if (method === 'userscripts:list') return readScripts().map(publicScript);
    if (method === 'userscripts:save') {
        const input = (args[0] || {}) as UserscriptInput;
        const scripts = readScripts();
        const inputId = typeof input.id === 'string' ? input.id : '';
        const index = inputId ? scripts.findIndex((script) => script.id === inputId) : -1;
        if (inputId && index < 0) throw createError(ERROR_CODES.SCRIPT_NOT_FOUND);
        const saved = normalizeScript(input, index >= 0 ? scripts[index] : null);
        if (index >= 0) scripts[index] = saved;
        else scripts.unshift(saved);
        const result = publicScript(saved);
        delete result.code;
        return writeScripts(scripts).then(() => result);
    }
    if (method === 'userscripts:remove') {
        const id = args[0];
        const scripts = readScripts();
        const next = scripts.filter((script) => script.id !== id);
        if (next.length === scripts.length) throw createError(ERROR_CODES.SCRIPT_NOT_FOUND);
        return writeScripts(next).then(() => true);
    }
    if (method === 'userscripts:toggle') {
        const [id, enabled] = args;
        if (typeof enabled !== 'boolean')
            throw new TypeError('Userscripts enabled state must be a boolean.');
        const scripts = readScripts();
        const script = scripts.find((item) => item.id === id);
        if (!script) throw createError(ERROR_CODES.SCRIPT_NOT_FOUND);
        script.enabled = enabled;
        script.updatedAt = new Date().toISOString();
        return writeScripts(scripts).then(() => publicScript(script));
    }
    if (method === 'userscripts:import-file') {
        const activeDialog =
            injectedDialog ||
            (() => {
                try {
                    return require('electron').dialog;
                } catch (_) {
                    return null;
                }
            })();
        if (!activeDialog) return Promise.resolve(null);
        const settings = advancedSettings;
        if (!settings) return Promise.resolve(null);
        return activeDialog
            .showOpenDialog(settings.getWindow(), {
                title: translate('importDialogTitle', settings.getLocale()),
                properties: ['openFile'],
                filters: [
                    {
                        name: translate('importFileType', settings.getLocale()),
                        extensions: ['js'],
                    },
                    {
                        name: translate('allFiles', settings.getLocale()),
                        extensions: ['*'],
                    },
                ],
            })
            .then((result: { canceled: boolean; filePaths: string[] }) => {
                if (result.canceled || !result.filePaths[0]) return null;
                const stat = fs.statSync(result.filePaths[0]);
                if (stat.size > MAX_SCRIPT_SIZE) throw createError(ERROR_CODES.SCRIPT_TOO_LARGE);
                const code = fs.readFileSync(result.filePaths[0], 'utf8');
                const metadata = parseMetadata(code);
                return {
                    code,
                    suggestedName:
                        firstMetadataValue(metadata, 'name') ||
                        path.basename(result.filePaths[0], '.js'),
                };
            });
    }
    throw new Error('Unknown Userscripts request.');
}

interface UserscriptApp {
    getPath(name: 'userData'): string;
    getAppPath?(): string;
    on(
        event: 'browser-window-created',
        listener: (event: unknown, win: UserscriptWindow) => void,
    ): unknown;
}

interface UserscriptContext {
    app: UserscriptApp;
    ipcMain: UserscriptIpcMain;
    advancedSettings: UserscriptSettings;
    dialog?: UserscriptDialog;
    appDir: string;
}

function register({
    app,
    ipcMain,
    advancedSettings: settings,
    dialog,
    appDir,
}: UserscriptContext): void {
    advancedSettings = settings;
    if (dialog) injectedDialog = dialog;
    const zaloAppDir =
        appDir ||
        path.join(
            typeof app.getAppPath === 'function'
                ? app.getAppPath()
                : path.resolve(__dirname, '..', '..', '..'),
            'app',
        );
    allowedZaloPages = new Set(
        ['index.html', 'child.html'].map((file) => path.resolve(zaloAppDir, 'pc-dist', file)),
    );
    storePath = path.join(app.getPath('userData'), 'userscripts.json');
    scriptCache = { path: '', mtimeMs: 0, size: -1, scripts: [] };
    registerIpc(ipcMain);
    if (advancedSettings && typeof advancedSettings.setUserscriptsHandler === 'function') {
        advancedSettings.setUserscriptsHandler(dispatch);
    }

    app.on('browser-window-created', (_event, win) => {
        win.webContents.on('dom-ready', () => {
            const url = win.webContents.getURL();
            if (!isZaloPageUrl(url)) return;
            runEnabledScripts(win);
        });
    });
}

module.exports = {
    register,
    parseMetadata,
    scriptMatches,
    normalizeScript,
    buildExecution,
    ERROR_CODES,
};
