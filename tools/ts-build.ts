import fs from 'node:fs';
import path from 'node:path';
import { transformSync, type TransformOptions } from 'oxc-transform';
import { minifySync } from 'oxc-minify';

const ROOT = path.resolve(__dirname, '..', '..');
const BUILD = path.join(ROOT, 'build');

const ENTRIES = ['main.ts', 'plugins', 'scripts', 'native', 'extensions', 'benchmarks', 'tests'];
const STATIC_ROOTS = [
    'plugins',
    'native/engines/zcall',
    'native/addons/zfile',
    'extensions',
    'tests',
];
const SKIP_DIR_NAMES: Record<string, true> = {
    node_modules: true,
    build: true,
    app: true,
    vendor: true,
    dist: true,
    temp: true,
    target: true,
    '.git': true,
    __pycache__: true,
    '.cargo': true,
};

// Renderer bundles are injected as strings into Zalo pages on every window, so
// their parse/compile cost and source size matter. Main-process code stays
// readable for stack traces.
const MINIFY_TARGETS = [
    /^plugins\/advanced-settings\/inject-menu\.js$/,
    /^plugins\/advanced-settings\/inject-menu-core\.js$/,
    /^plugins\/language-core\/renderer\.js$/,
    /^plugins\/offline\/renderer\.js$/,
    /^plugins\/recalled-messages\/(?:log|renderer)\.js$/,
    /^plugins\/zadark\/renderer\.js$/,
];

const ZCALL_SKIP = [
    /(^|\/)(target|\.cargo|__pycache__)\//,
    /\.(rs|pyc)$/,
    /(^|\/)(Cargo\.toml|Cargo\.lock|build\.rs|rust-toolchain\.toml)$/,
    /(^|\/)audio\//,
];

interface WalkOptions {
    includeTs?: boolean;
    includeStatic?: boolean;
}

function walk(absPath: string, options: WalkOptions, out: string[] = []): string[] {
    if (!fs.existsSync(absPath)) return out;
    const stat = fs.statSync(absPath);
    if (stat.isFile()) {
        out.push(absPath);
        return out;
    }
    for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
        if (entry.isDirectory() && SKIP_DIR_NAMES[entry.name]) continue;
        const child = path.join(absPath, entry.name);
        if (entry.isDirectory()) walk(child, options, out);
        else if (options.includeTs && entry.name.endsWith('.ts')) out.push(child);
        else if (options.includeStatic && !entry.name.endsWith('.ts')) out.push(child);
    }
    return out;
}

function relative(absPath: string): string {
    return path.relative(ROOT, absPath).split(path.sep).join('/');
}

function build() {
    const options: TransformOptions = {
        lang: 'ts',
        sourceType: 'commonjs',
        target: 'es2022',
        sourcemap: false,
    };

    for (const entry of fs.readdirSync(BUILD)) {
        if (entry !== 'tools') fs.rmSync(path.join(BUILD, entry), { recursive: true, force: true });
    }

    let emitted = 0;
    for (const entry of ENTRIES) {
        for (const file of walk(path.join(ROOT, entry), { includeTs: true })) {
            if (relative(file).startsWith('tools/')) continue;
            const rel = relative(file);
            const source = fs.readFileSync(file, 'utf8');
            const result = transformSync(rel, source, options);
            if (result.errors.length > 0) {
                throw new Error(
                    `${rel}: ${result.errors.map((error) => error.message).join('; ')}`,
                );
            }
            const out = path.join(BUILD, rel.replace(/\.ts$/, '.js'));
            const outRel = path.relative(BUILD, out).split(path.sep).join('/');
            let code = result.code;
            if (MINIFY_TARGETS.some((pattern) => pattern.test(outRel))) {
                const keepStableNames =
                    outRel.endsWith('advanced-settings/inject-menu.js') ||
                    outRel.endsWith('language-core/renderer.js');
                const minified = minifySync(outRel, code, {
                    compress: keepStableNames
                        ? { keepNames: { function: true, class: true } }
                        : true,
                    // Harnesses patch stable identifiers in these two scripts;
                    // keep their names readable.
                    mangle: !keepStableNames,
                    codegen: { removeWhitespace: true },
                });
                if (minified.errors.length > 0) {
                    throw new Error(
                        `${rel}: minify failed: ${minified.errors.map((error) => error.message).join('; ')}`,
                    );
                }
                code = minified.code + '\n//# sourceURL=zalo-linux/' + outRel + '\n';
            }
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, code);
            emitted += 1;
        }
    }

    let copied = 0;
    for (const entry of STATIC_ROOTS) {
        for (const file of walk(path.join(ROOT, entry), { includeStatic: true })) {
            const rel = relative(file);
            if (entry === 'native/engines/zcall' && ZCALL_SKIP.some((rule) => rule.test(rel))) {
                continue;
            }
            const out = path.join(BUILD, rel);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.copyFileSync(file, out);
            copied += 1;
        }
    }

    const leftovers = walk(BUILD, { includeTs: true }).filter((file) => file.endsWith('.ts'));
    if (leftovers.length > 0) {
        throw new Error(`build/ contains TypeScript: ${leftovers.map(relative).join(', ')}`);
    }

    console.log(
        `[ts-build] emitted ${emitted} JS files, copied ${copied} static files -> ${BUILD}`,
    );
}

try {
    build();
} catch (error) {
    console.error('[ts-build] failed:', error instanceof Error ? error.message : error);
    process.exit(1);
}
