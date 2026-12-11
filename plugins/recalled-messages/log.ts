// Pure storage logic for recalled messages. Injected into the Zalo page before
// renderer.js, and required directly by the tests.
interface RecallMessageShape {
    catId?: unknown;
    id?: unknown;
    duration?: unknown;
    title?: unknown;
    description?: unknown;
    href?: unknown;
    thumb?: unknown;
    [key: string]: unknown;
}

interface RecallEntryShape {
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

interface RecallLogGlobal {
    __zaloLinuxRecallLog?: unknown;
}

(function (root: Window | typeof globalThis) {
    'use strict';

    const STORAGE_KEY = 'zalo-linux:recalled-messages';
    const MAX_ITEMS = 500;
    const MAX_TEXT = 4000;

    // What convertToRecalled leaves behind. Zalo calls it again for messages
    // that were already recalled (e.g. when reloading a conversation), and
    // those must not be stored as if they were the original content.
    const PLACEHOLDERS = ['[Tin nhắn đã được thu hồi]', '[Tin nhắn đã bị xóa]'];
    function alreadyRecalled(message: unknown): boolean {
        if (typeof message === 'string') return PLACEHOLDERS.includes(message);
        const value = message as RecallMessageShape;
        return !!message && typeof message === 'object' && value.catId === 0 && value.id === 0;
    }

    // Text messages carry a string; links, photos and files carry an object.
    function summarize(message: unknown): string {
        if (typeof message === 'string') return message.slice(0, MAX_TEXT);
        if (!message || typeof message !== 'object') return '';
        const value = message as RecallMessageShape;
        return ['title', 'description', 'href', 'thumb']
            .map((key) => (typeof value[key] === 'string' ? value[key] : ''))
            .filter(Boolean)
            .join('\n')
            .slice(0, MAX_TEXT);
    }

    // Photos keep only a link to Zalo's CDN, not the image itself, so storage
    // stays small. Prefer the mid-size rendition over the original.
    function imageUrl(
        message: unknown,
        keys: string[] = ['normalUrl', 'hdUrl', 'oriUrl', 'thumbUrl'],
    ): string {
        if (!message || typeof message !== 'object') return '';
        const record = message as RecallMessageShape;
        for (const key of keys) {
            const value = record[key];
            if (typeof value === 'string' && value.startsWith('https://')) return value;
        }
        return '';
    }

    // Videos carry a duration; their oriUrl is the video file and thumbUrl the
    // cover. Photos have no duration and use oriUrl for the full-size image.
    function media(message: unknown): { image: string; imageFull: string; video: string } {
        const value = message as RecallMessageShape;
        if (message && typeof message === 'object' && typeof value.duration === 'number') {
            return {
                image: imageUrl(message, ['thumbUrl']),
                imageFull: '',
                video: imageUrl(message, ['oriUrl']),
            };
        }
        const image = imageUrl(message);
        return {
            image,
            imageFull: image ? imageUrl(message, ['oriUrl', 'hdUrl', 'normalUrl']) || image : '',
            video: '',
        };
    }

    // Options:
    // - onWrite runs after every change so the caller can flush it to disk;
    //   Chromium otherwise commits localStorage a few seconds later and a
    //   SIGTERM in between (logout, shutdown) silently undoes a deletion.
    // - owner returns the logged-in account id. Several accounts can share one
    //   Zalo profile, so entries are tagged and only the owner's are visible.
    function createRecallLog(
        storage: Storage,
        {
            now = Date.now,
            onWrite = () => {},
            owner = () => '',
        }: { now?: () => number; onWrite?: () => void; owner?: () => string } = {},
    ) {
        function loadAll(): RecallEntryShape[] {
            try {
                const items = JSON.parse(storage.getItem(STORAGE_KEY) || '[]');
                // Older entries may hold a placeholder captured before it was filtered.
                return Array.isArray(items)
                    ? (items as unknown[]).filter(
                          (item): item is RecallEntryShape =>
                              !!item &&
                              typeof item === 'object' &&
                              !PLACEHOLDERS.includes((item as RecallEntryShape).text),
                      )
                    : [];
            } catch (_) {
                return [];
            }
        }

        // Entries from before accounts were tagged have no owner.
        function mine(item: RecallEntryShape, me: string): boolean {
            return item.owner ? item.owner === me : true;
        }

        function load() {
            const me = String(owner() || '');
            return loadAll().filter((item) => mine(item, me));
        }

        function save(items: RecallEntryShape[]): void {
            let kept = items.slice(-MAX_ITEMS);
            // localStorage is shared with Zalo itself; when it is full, drop the
            // oldest entries rather than losing the newest one.
            for (;;) {
                try {
                    if (kept.length) storage.setItem(STORAGE_KEY, JSON.stringify(kept));
                    else storage.removeItem(STORAGE_KEY);
                    break;
                } catch (error) {
                    if (kept.length <= 1) throw error;
                    kept = kept.slice(Math.ceil(kept.length / 2));
                }
            }
            onWrite();
        }

        // Returns true when a new entry was stored. Zalo converts the same
        // message more than once per recall, so entries are keyed by msgId.
        function remember(msg: unknown): boolean {
            const message = msg as {
                msgId?: unknown;
                message?: unknown;
                fromUid?: unknown;
                toUid?: unknown;
                idTo?: unknown;
                dName?: unknown;
                sendDttm?: unknown;
            } | null;
            if (!message || !message.msgId || alreadyRecalled(message.message)) return false;
            const text = summarize(message.message);
            const { image, imageFull, video } = media(message.message);
            if (!text && !image && !video) return false;
            const items = loadAll();
            const msgId = String(message.msgId);
            if (items.some((item) => item.msgId === msgId)) return false;
            items.push({
                msgId,
                owner: String(owner() || ''),
                fromUid: String(message.fromUid || ''),
                toUid: String(message.toUid || message.idTo || ''),
                name: String(message.dName || ''),
                text,
                image,
                imageFull,
                video,
                sentAt: Number(message.sendDttm) || null,
                recalledAt: now(),
            });
            save(items);
            return true;
        }

        // Zalo reports the conversation separately, right after converting the
        // message; the sender/receiver pair alone cannot tell groups apart.
        function assignConversation(msgId: string, conversationId: string): boolean {
            if (!msgId || !conversationId) return false;
            const items = loadAll();
            const item = items.find((entry) => entry.msgId === String(msgId));
            if (!item || item.conversationId === String(conversationId)) return false;
            item.conversationId = String(conversationId);
            save(items);
            return true;
        }

        function forConversation(conversationId: string): RecallEntryShape[] {
            if (!conversationId) return [];
            return load().filter((item) => item.conversationId === String(conversationId));
        }

        // Removes the current account's entries that match; returns how many.
        function removeMine(test: (item: RecallEntryShape) => boolean): number {
            const me = String(owner() || '');
            const items = loadAll();
            const kept = items.filter((item) => !(mine(item, me) && test(item)));
            if (kept.length !== items.length) save(kept);
            return items.length - kept.length;
        }

        function clearConversation(conversationId: string): number {
            if (!conversationId) return 0;
            return removeMine((item) => item.conversationId === String(conversationId));
        }

        // "Xoá hết" in the panel: only the logged-in account's entries.
        function clear(): number {
            return removeMine(() => true);
        }

        // Turning the feature off: every account's entries.
        function clearAll(): void {
            storage.removeItem(STORAGE_KEY);
            onWrite();
        }

        return {
            load,
            remember,
            assignConversation,
            forConversation,
            clearConversation,
            clear,
            clearAll,
        };
    }

    const api = { STORAGE_KEY, MAX_ITEMS, MAX_TEXT, summarize, imageUrl, createRecallLog };
    // In the page only the global is used; never touch a `module` the page
    // itself may expose.
    if (typeof window === 'object') (root as unknown as RecallLogGlobal).__zaloLinuxRecallLog = api;
    else if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window === 'object' ? window : globalThis);
