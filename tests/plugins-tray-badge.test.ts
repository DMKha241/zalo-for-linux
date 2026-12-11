'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const badgeIcon = require(path.join(__dirname, '..', 'plugins', 'tray-badge', 'badge-icon'));
const trayBadge = require(path.join(__dirname, '..', 'plugins', 'tray-badge'));

const { renderTrayBadge, renderTrayBadgeBitmap, toTrayBitmap, decodePng, encodePng } = badgeIcon;

function solidPng(width: number, height: number): Buffer {
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = 20;
        data[i + 1] = 120;
        data[i + 2] = 220;
        data[i + 3] = 255;
    }
    return encodePng(width, height, data);
}

describe('Tray badge bitmap and lazy updates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-tray-badge-'));
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('renders the same pixels as the PNG path and leaves the base image untouched', () => {
        const basePng = solidPng(64, 64);
        const baseImage = decodePng(basePng);
        const before = Buffer.from(baseImage.data);

        const bitmap = renderTrayBadgeBitmap(baseImage, 5);
        const expected = toTrayBitmap(decodePng(renderTrayBadge(basePng, 5)).data);

        assert.deepEqual(bitmap.data, expected);
        assert.deepEqual(Buffer.from(baseImage.data), before);
        assert.equal(bitmap.width, 64);
        assert.equal(bitmap.height, 64);

        const transparent = new Uint8Array([200, 100, 50, 128, 10, 20, 30, 255]);
        const premultiplied = toTrayBitmap(transparent);
        assert.deepEqual([...premultiplied], [25, 50, 100, 128, 30, 20, 10, 255]);
    });

    it('defers the base icon read and coalesces a burst into one render', async () => {
        const iconDir = path.join(dir, 'pc-dist');
        fs.mkdirSync(iconDir, { recursive: true });
        fs.writeFileSync(path.join(iconDir, 'favicon-256x256.png'), solidPng(64, 64));

        const reads: string[] = [];
        const originalRead = fs.readFileSync;
        fs.readFileSync = (file: unknown, ...args: unknown[]) => {
            reads.push(String(file));
            return originalRead(file, ...args);
        };

        const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
        const app = {
            setBadgeCount: (_count?: number) => true,
            on(event: string, listener: (...args: unknown[]) => void) {
                const list = handlers.get(event) || [];
                list.push(listener);
                handlers.set(event, list);
                return this;
            },
        };
        const tray = {
            isDestroyed: () => false,
            images: [] as unknown[],
            setImage(image: unknown) {
                tray.images.push(image);
            },
        };
        let bitmapCalls = 0;
        const nativeImage = {
            createFromBitmap(_buffer: Buffer, _options: { width: number; height: number }) {
                bitmapCalls += 1;
                return { kind: 'bitmap' };
            },
            createFromBuffer(_buffer: Buffer) {
                return { kind: 'png' };
            },
        };
        const ipcMain = { on() {} };

        try {
            trayBadge.register({
                app,
                ipcMain,
                tray,
                nativeImage,
                appDir: dir,
                iconPath: 'tray-icon',
            });

            assert.equal(reads.length, 0, 'register must not read the icon');
            assert.equal(tray.images.length, 0);
            assert.equal(bitmapCalls, 0);

            for (let i = 1; i <= 50; i += 1) app.setBadgeCount(i);
            assert.equal(bitmapCalls, 0, 'burst must wait for the coalesce timer');

            await new Promise((resolve) =>
                setTimeout(resolve, trayBadge._private.RENDER_DELAY_MS + 40),
            );

            assert.equal(reads.length, 1, 'first badge reads the icon once');
            assert.equal(bitmapCalls, 1, 'a burst renders one image');
            assert.equal(tray.images.length, 1);

            app.setBadgeCount(0);
            assert.equal(tray.images.length, 2);
            assert.equal(tray.images[1], 'tray-icon');

            app.setBadgeCount(7);
            await new Promise((resolve) =>
                setTimeout(resolve, trayBadge._private.RENDER_DELAY_MS + 40),
            );
            assert.equal(bitmapCalls, 2);
            assert.equal(reads.length, 1, 'base icon stays cached after the first read');
        } finally {
            fs.readFileSync = originalRead;
        }
    });
});
