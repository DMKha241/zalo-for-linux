// Shared shapes for the browser globals and host callbacks that plugins expose
// across the injected-script / main-process boundary. Type-only; never import
// this file at runtime.

export {};

export interface LanguageUpdateRequest {
    type: 'LANGUAGE_UPDATE_REQUEST';
    requestId: string;
    locale: 'vi' | 'en';
    previousLocale?: 'vi' | 'en' | null;
    source?: string;
    timestamp: number;
}

export interface ZaloLanguagePlugin {
    id: string;
    onLanguageUpdateRequest?(request: LanguageUpdateRequest): void;
}

export interface ZaloLanguageStatus {
    ready?: boolean;
    locale?: 'vi' | 'en' | null;
    [key: string]: unknown;
}

export interface ZaloLanguageApi {
    getLocale(): 'vi' | 'en' | null;
    getStatus(): ZaloLanguageStatus;
    translate(plugin: string, key: string, locale?: string): string;
    registerPlugin(plugin: ZaloLanguagePlugin): () => void;
}

export interface ZaloPluginRegistry {
    registerSlot(slot: string, item: Record<string, unknown>): boolean;
    updateSlot(slot: string, id: string, item: Record<string, unknown>): unknown;
    registerComponent?(spec: Record<string, unknown>): boolean;
    registerModuleHook?(hook: Record<string, unknown>): boolean;
}

export interface WebpackModuleRecord {
    exports?: unknown;
}

export interface WebpackRequire {
    c?: Record<string, WebpackModuleRecord>;
    m?: Record<string, unknown>;
    (id: string | number): unknown;
}

export interface LanguageBridgeState {
    version: 1;
    locale: 'vi' | 'en';
    timestamp: number;
}

export interface OfflineBridge {
    request(action: string, payload?: unknown): Promise<unknown>;
    reportActive?(active: boolean): void;
    loadRenderer?(): string;
    isActive?(): boolean;
}

export interface RecallEntry {
    msgId: string;
    owner: string;
    fromUid: string;
    toUid: string;
    name: string;
    text: string;
    image: string;
    imageFull: string;
    video: string;
    sentAt: number | null;
    recalledAt: number;
    conversationId?: string;
}

export interface RecallLogApi {
    load(): RecallEntry[];
    remember(message: unknown): boolean;
    assignConversation(msgId: string, conversationId: string): boolean;
    forConversation(conversationId: string): RecallEntry[];
    clearConversation(conversationId: string): number;
    clear(): number;
    clearAll(): void;
}

export interface RecallLogModule {
    STORAGE_KEY: string;
    MAX_ITEMS: number;
    MAX_TEXT: number;
    createRecallLog(
        storage: Storage,
        options?: {
            now?: () => number;
            onWrite?: () => void;
            owner?: () => string;
        },
    ): RecallLogApi;
}

declare global {
    var __zcapDelayMs: ((withZalo?: boolean) => number) | undefined;

    interface Window {
        ZaloLanguage?: ZaloLanguageApi;
        ZaloLanguageManager?: unknown;
        zaloLanguageManager?: unknown;
        ZaloPluginRegistry?: ZaloPluginRegistry;
        ZaloAdvancedSettingsLanguage?: {
            getLocale(): string;
            subscribe(callback: (detail: unknown) => void): () => void;
        };
        ZaloAdvancedSettingsNative?: Record<string, unknown>;
        __zaloAdvancedMenuCoreInstalled?: boolean;
        __zaloAdvancedMenuInstalled?: boolean;
        __zaloAdvancedPanelInstalled?: boolean;
        __zaloAdvancedPanelRequested?: boolean;
        __zaloAdvancedPanelReady?: boolean;
        __zaloAdvancedRenderPanel?: (React: unknown) => unknown;
        __zaloAdvancedSettingsRegistered?: boolean;
        __zaloAdvancedSettingsMessages?: Record<string, Record<string, string>>;
        __zaloAdvancedSetLocale?: (locale: string, metadata?: Record<string, unknown>) => boolean;
        __zaloAdvancedTakeRequest?: (requestId: string) => unknown;
        __zaloAdvancedReceive?: (response: unknown) => void;
        __zaloAdvancedShowPanel?: () => void;
        __zaloAdvancedHidePanel?: () => void;
        __zaloLinuxRecallLog?: RecallLogModule;
        __zaloLinuxRecalled?: { stop(): void };
        __zaloLinuxRecalledMessages?: Record<string, Record<string, string>>;
        __zaloOffline?: unknown;
        __zaloOfflineBridge?: OfflineBridge;
        __zaloLinuxOfflineMessages?: Record<string, Record<string, string>>;
        __ZALO_LANGUAGE_BRIDGE__?: LanguageBridgeState;
        __zaloLanguageTransport?: { publishLocale?(locale: string): void };
        __webpack_require__?: WebpackRequire;
        webpackRequire?: WebpackRequire;
        webpackJsonp?: { push(entry: unknown): unknown };
        __zadark?: unknown;
        __zadarkThemeSyncInstalled?: boolean;
        __zadarkThemeSync?: Record<string, unknown>;
        __zflZadarkInjected?: boolean;
    }
}
