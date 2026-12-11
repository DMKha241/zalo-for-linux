'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const userscriptsPlugin = require('../plugins/userscripts');

function createScript(name: string, code: string) {
    return {
        id: name,
        name,
        description: '',
        version: '1',
        enabled: true,
        code,
        metadata: { match: 'https://chat.zalo.me/*' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
    };
}

describe('Userscripts store cache', () => {
    it('reads the store once per unchanged dom-ready and reloads after an edit', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-userscripts-cache-'));
        const appDir = path.join(root, 'app');
        const userData = path.join(root, 'user-data');
        const page = path.join(appDir, 'pc-dist', 'index.html');
        fs.mkdirSync(path.dirname(page), { recursive: true });
        fs.mkdirSync(userData, { recursive: true });
        fs.writeFileSync(page, '<!doctype html>');

        const store = path.join(userData, 'userscripts.json');
        fs.writeFileSync(
            store,
            JSON.stringify({
                version: 1,
                scripts: [createScript('one', 'console.log(1);')],
            }),
        );

        const reads: string[] = [];
        const originalRead = fs.readFileSync;
        const originalStat = fs.statSync;
        try {
            const app = new EventEmitter();
            app.getPath = () => userData;
            const ipcMain = { handle() {} };
            const advancedSettings = {
                setUserscriptsHandler() {},
                assertManagerSender() {},
                getWindow: () => null,
                getLocale: () => 'vi',
            };
            const webContents = new EventEmitter();
            webContents.mainFrame = {};
            webContents.getURL = () => pathToFileURL(page).href;
            webContents.executeJavaScript = () => Promise.resolve();
            const win = new EventEmitter();
            win.webContents = webContents;
            win.isDestroyed = () => false;

            userscriptsPlugin.register({
                app,
                ipcMain,
                advancedSettings,
                appDir,
            });
            app.emit('browser-window-created', {}, win);

            fs.readFileSync = (file, ...args) => {
                const name = String(file);
                if (name === store) reads.push(name);
                return originalRead(file, ...args);
            };
            fs.statSync = (file, ...args) => originalStat(file, ...args);

            webContents.emit('dom-ready');
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(reads.length, 1);

            webContents.emit('dom-ready');
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(reads.length, 1, 'unchanged store is reused');

            fs.writeFileSync(
                store,
                JSON.stringify({
                    version: 1,
                    scripts: [
                        createScript('one', 'console.log(1);'),
                        createScript('two', 'console.log(2);'),
                    ],
                }),
            );
            webContents.emit('dom-ready');
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(reads.length, 2, 'a changed size invalidates the cache');
        } finally {
            fs.readFileSync = originalRead;
            fs.statSync = originalStat;
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
