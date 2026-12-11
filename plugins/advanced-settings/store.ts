'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const SOUND_KINDS = ['ringtone', 'ringback'] as const;
type SoundKind = (typeof SOUND_KINDS)[number];

interface AdvancedSettings {
    ringtone: string;
    ringback: string;
    zcapDelayWithZalo: number;
    zcapDelayWithoutZalo: number;
    keepRecalled: boolean;
}
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'webm'];

const ERROR_CODES = Object.freeze({
    INVALID_SOUND_KIND: 'ADVANCED_SETTINGS_INVALID_SOUND_KIND',
    INVALID_DELAY: 'ADVANCED_SETTINGS_INVALID_DELAY',
    NEGATIVE_DELAY: 'ADVANCED_SETTINGS_NEGATIVE_DELAY',
    MAX_DELAY_EXCEEDED: 'ADVANCED_SETTINGS_MAX_DELAY_EXCEEDED',
    INVALID_PATH: 'ADVANCED_SETTINGS_INVALID_PATH',
    ABSOLUTE_PATH_REQUIRED: 'ADVANCED_SETTINGS_ABSOLUTE_PATH_REQUIRED',
    UNSUPPORTED_AUDIO_FORMAT: 'ADVANCED_SETTINGS_UNSUPPORTED_AUDIO_FORMAT',
    AUDIO_FILE_UNREADABLE: 'ADVANCED_SETTINGS_AUDIO_FILE_UNREADABLE',
    INVALID_VALUE: 'ADVANCED_SETTINGS_INVALID_VALUE',
    INVALID_SCREENSHOT_KIND: 'ADVANCED_SETTINGS_INVALID_SCREENSHOT_KIND',
    INVALID_DEV_MODE_VALUE: 'ADVANCED_SETTINGS_INVALID_DEV_MODE_VALUE',
});

function createError(code: string): Error & { code: string } {
    const error = new Error(code) as Error & { code: string };
    error.code = code;
    return error;
}

const DEFAULT_SETTINGS: Readonly<AdvancedSettings> = Object.freeze({
    ringtone: '',
    ringback: '',
    zcapDelayWithZalo: 0,
    zcapDelayWithoutZalo: 0,
    keepRecalled: false,
});

function defaultSoundUrl(kind: string): string {
    if (!(SOUND_KINDS as readonly string[]).includes(kind))
        throw createError(ERROR_CODES.INVALID_SOUND_KIND);
    const devAssets = path.join(__dirname, '..', '..', '..', 'app', 'zcall-assets');
    const assets = fs.existsSync(devAssets)
        ? devAssets
        : path.join(path.dirname(process.execPath), 'app', 'zcall-assets');
    return pathToFileURL(path.join(assets, 'sound', `zalo_${kind}.mp3`)).href;
}

function validateScreenshotDelay(value: unknown, fallbackDefault = 0): number {
    if (value === undefined || value === null || value === '') {
        return fallbackDefault;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || isNaN(parsed)) {
        throw createError(ERROR_CODES.INVALID_DELAY);
    }
    if (parsed < 0) {
        throw createError(ERROR_CODES.NEGATIVE_DELAY);
    }
    if (parsed > 10000) {
        throw createError(ERROR_CODES.MAX_DELAY_EXCEEDED);
    }
    return Math.round(parsed);
}

function createStore(userDataDir: string) {
    const filename = path.join(userDataDir, 'zalo-linux-settings.json');

    function readRaw(): Record<string, unknown> {
        try {
            const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
            return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT')
                console.error(
                    '[advanced-settings] Cannot read settings:',
                    (error as Error).message,
                );
            return {};
        }
    }

    function read(): AdvancedSettings {
        const settings: AdvancedSettings = { ...DEFAULT_SETTINGS };
        try {
            const saved = readRaw();
            for (const kind of SOUND_KINDS) {
                if (typeof saved[kind] === 'string') settings[kind] = saved[kind];
            }
            if (
                typeof saved.zcapDelayWithZalo === 'number' &&
                Number.isFinite(saved.zcapDelayWithZalo) &&
                saved.zcapDelayWithZalo >= 0
            ) {
                settings.zcapDelayWithZalo = Math.round(saved.zcapDelayWithZalo);
            }
            if (
                typeof saved.zcapDelayWithoutZalo === 'number' &&
                Number.isFinite(saved.zcapDelayWithoutZalo) &&
                saved.zcapDelayWithoutZalo >= 0
            ) {
                settings.zcapDelayWithoutZalo = Math.round(saved.zcapDelayWithoutZalo);
            }
            if (saved.keepRecalled === true) settings.keepRecalled = true;
        } catch (error) {
            console.error('[advanced-settings] Cannot read settings:', (error as Error).message);
        }
        return settings;
    }

    function validateKind(kind: string): asserts kind is SoundKind {
        if (!(SOUND_KINDS as readonly string[]).includes(kind))
            throw createError(ERROR_CODES.INVALID_SOUND_KIND);
    }

    function validatePath(value: unknown): string {
        if (typeof value !== 'string') throw createError(ERROR_CODES.INVALID_PATH);
        if (!value) return '';
        if (!path.isAbsolute(value)) throw createError(ERROR_CODES.ABSOLUTE_PATH_REQUIRED);
        if (!AUDIO_EXTENSIONS.includes(path.extname(value).slice(1).toLowerCase())) {
            throw createError(ERROR_CODES.UNSUPPORTED_AUDIO_FORMAT);
        }
        try {
            if (!fs.statSync(value).isFile()) throw new Error('not a file');
            fs.accessSync(value, fs.constants.R_OK);
        } catch (_) {
            throw createError(ERROR_CODES.AUDIO_FILE_UNREADABLE);
        }
        return path.normalize(value);
    }

    function write(settings: Partial<AdvancedSettings>) {
        fs.mkdirSync(userDataDir, { recursive: true });
        const merged = { ...readRaw(), ...settings };
        const temporary = filename + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify(merged, null, 2), { mode: 0o600 });
        fs.renameSync(temporary, filename);
        return merged;
    }

    function save(kind: string, value: unknown) {
        validateKind(kind);
        const validated = validatePath(value);
        return write({ ...read(), [kind]: validated });
    }

    function setKeepRecalled(value: unknown) {
        if (typeof value !== 'boolean') throw createError(ERROR_CODES.INVALID_VALUE);
        return write({ ...read(), keepRecalled: value });
    }
    function saveScreenshotDelay(kind: string, value: unknown) {
        let key;
        let fallback;
        if (kind === 'withZalo') {
            key = 'zcapDelayWithZalo';
            fallback = DEFAULT_SETTINGS.zcapDelayWithZalo;
        } else if (kind === 'withoutZalo') {
            key = 'zcapDelayWithoutZalo';
            fallback = DEFAULT_SETTINGS.zcapDelayWithoutZalo;
        } else {
            throw createError(ERROR_CODES.INVALID_SCREENSHOT_KIND);
        }

        const validated = validateScreenshotDelay(value, fallback);
        return write({ ...read(), [key]: validated });
    }

    function soundUrls() {
        const settings = read();
        const urls: Partial<Record<SoundKind, string>> = {};
        for (const kind of SOUND_KINDS) {
            try {
                const value = validatePath(settings[kind]);
                if (value) urls[kind] = pathToFileURL(value).href;
            } catch (_) {
                /* Missing or unreadable files use Zalo's default sound. */
            }
        }
        return urls;
    }

    return {
        read,
        save,
        saveScreenshotDelay,
        setKeepRecalled,
        soundUrls,
        validateKind,
        validatePath,
    };
}

module.exports = {
    createStore,
    AUDIO_EXTENSIONS,
    defaultSoundUrl,
    DEFAULT_SETTINGS,
    validateScreenshotDelay,
    ERROR_CODES,
    createError,
};
