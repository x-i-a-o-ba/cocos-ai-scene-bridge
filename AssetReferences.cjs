'use strict';

const fs = require('fs');
const path = require('path');

function compressedUUID(uuid, head = 5) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const hex = uuid.replace(/-/g, '');
    let result = hex.slice(0, head);
    for (let i = head; i < hex.length; i += 3) {
        const value = parseInt(hex.slice(i, i + 3), 16);
        result += chars[value >> 6] + chars[value & 63];
    }
    return result;
}

function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(file);
        return entry.isFile() ? [file] : [];
    });
}

function collectIds(meta, ids) {
    if (meta.uuid) {
        ids.add(meta.uuid);
        const [base, suffix] = meta.uuid.split('@');
        if (/^[0-9a-f]{32}$/i.test(base.replace(/-/g, ''))) {
            for (const head of [2, 5]) ids.add(compressedUUID(base, head) + (suffix ? '@' + suffix : ''));
        }
    }
    for (const sub of Object.values(meta.subMetas || {})) collectIds(sub, ids);
}

function findReferences(project, target) {
    const assets = fs.realpathSync(path.join(project, 'assets'));
    target = fs.realpathSync(target);
    if (!target.startsWith(assets + path.sep)) throw new Error('资源必须位于工程 assets 子目录');
    const inside = file => file === target || file.startsWith(target + path.sep);
    const files = walk(assets);
    const targets = files.filter(file => inside(file) && !file.endsWith('.meta'));
    const ids = new Set();
    for (const asset of new Set([target, ...targets])) {
        const metaFile = asset + '.meta';
        if (!fs.existsSync(metaFile)) throw new Error('缺少资源元数据 ' + metaFile);
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8').replace(/^\uFEFF/, ''));
        if (!meta.uuid) throw new Error('缺少 UUID ' + metaFile);
        collectIds(meta, ids);
    }

    // 脚本的相对导入、db:// 路径及 resources.load 的字面量都可静态核对。
    const slash = value => value.replace(/\\/g, '/');
    const resourceKeys = new Set();
    for (const file of targets) {
        const rel = slash(path.relative(assets, file));
        if (rel.startsWith('resources/')) resourceKeys.add(rel.slice(10).replace(/\.[^./]+$/, ''));
    }
    const references = [];
    const extensions = path.join(project, 'extensions');
    const consumers = [...files];
    if (fs.existsSync(extensions)) {
        for (const dir of fs.readdirSync(extensions)) {
            for (const folder of ['package_assets', 'src']) {
                const base = path.join(extensions, dir, folder);
                if (fs.existsSync(base)) consumers.push(...walk(base));
            }
        }
    }
    const tokens = [...ids];
    for (const file of consumers) {
        if (inside(file) || file === target + '.meta' || !/\.(scene|prefab|mtl|anim|json|pmtl|effect|ts|js|mjs|cjs|meta|controller|graph|atlas)$/i.test(file)) continue;
        const text = fs.readFileSync(file, 'utf8');
        let used = tokens.some(id => text.includes(id));
        if (!used && /\.(ts|js|mjs|cjs)$/.test(file)) {
            for (const match of text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]([^'"]+)['"]/g)) {
                const spec = match[1];
                if (!spec.startsWith('.') && !spec.startsWith('db://assets/')) continue;
                const resolved = spec.startsWith('.') ? path.resolve(path.dirname(file), spec) : path.resolve(assets, spec.slice(12));
                if ([resolved, resolved + '.ts', resolved + '.js', path.join(resolved, 'index.ts')].some(inside)) {
                    used = true;
                    break;
                }
            }
            for (const match of text.matchAll(/\bresources\.(load|loadDir|preload|preloadDir)\s*\(\s*['"]([^'"]+)['"]/g)) {
                if (resourceKeys.has(match[2]) || [...resourceKeys].some(key =>
                    match[2].startsWith(key + '/') || (match[1].endsWith('Dir') && key.startsWith(match[2] + '/')))) used = true;
            }
        }
        if (used) references.push(slash(path.relative(project, file)));
    }
    return references.sort();
}

module.exports = { compressedUUID, findReferences };
