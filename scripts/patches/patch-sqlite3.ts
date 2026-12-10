const fs = require('fs-extra');
const path = require('path');
const logger = require('../utils/logger');

const {
    APP_NATIVE_LIBS,
    NATIVE_ADDONS_DIR,
    ROOT,
    resolvePrebuiltBinary,
} = require('../utils/paths');

const ADDON_DIR = path.join(NATIVE_ADDONS_DIR, 'sqlite3');
const TARGET_DIR = path.join(APP_NATIVE_LIBS, 'sqlite3');

async function main() {
    fs.ensureDirSync(TARGET_DIR);

    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const bindingDir = path.join(TARGET_DIR, 'binding', `napi-linux-${arch}`);
    fs.ensureDirSync(bindingDir);
    const rootBinary = path.join(ROOT, 'target', 'release', 'sqlite3.node');
    const localBinary = path.join(ADDON_DIR, 'target', 'release', 'sqlite3.node');
    const fallbackBinary = fs.existsSync(rootBinary) ? rootBinary : localBinary;
    const binary = resolvePrebuiltBinary('sqlite3.node', fallbackBinary);
    if (!fs.existsSync(binary)) {
        throw new Error(
            `Missing pre-built sqlite3 at: ${binary}. Please run "npm run build:native sqlite3" first.`,
        );
    }
    fs.copyFileSync(binary, path.join(bindingDir, 'node_sqlite3.node'));
    const loader = path.join(TARGET_DIR, 'sqlite3-binding.js');
    if (fs.existsSync(loader)) {
        const source = fs.readFileSync(loader, 'utf8');
        const updated = source.replace(/napi-v6-/g, 'napi-');
        if (updated !== source) fs.writeFileSync(loader, updated);
    }
    const wrapper = path.join(TARGET_DIR, 'sqlite3.js');
    if (fs.existsSync(wrapper)) {
        const marker = '// zalo-for-linux native fast paths';
        const source = fs.readFileSync(wrapper, 'utf8');
        const index = source.indexOf(marker);
        const base = (index >= 0 ? source.slice(0, index) : source).trimEnd();
        fs.writeFileSync(
            wrapper,
            base +
                `\n${marker}\n` +
                `Database.prototype.run = function(sql){ return this._run.apply(this, arguments); };\n` +
                `Database.prototype.get = function(sql){ return this._get.apply(this, arguments); };\n` +
                `Database.prototype.all = function(sql){ return this._all.apply(this, arguments); };\n`,
        );
    }
    logger.dim('Installed Rust node_sqlite3.node');
}

if (require.main === module) {
    main().catch((error) => {
        logger.error(error.message);
        process.exit(1);
    });
}

module.exports = { main };
