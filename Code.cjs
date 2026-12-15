'use strict';
// 本地只读查询。缓存签名和源码位置，不保留语法树，也不执行被查询的脚本。
const fs = require('node:fs');
const path = require('node:path');
const { root, loadTypeScript } = require('./Compiler.cjs');
const ts = loadTypeScript();
const cache = new Map();

function indexFile(file, text) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
    const imports = new Set(), types = [];
    const has = (node, kind) => node.modifiers?.some(m => m.kind === kind);
    function visit(node) {
        const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
            : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : null;
        if (spec && ts.isStringLiteralLike(spec)) imports.add(spec.text);
        ts.forEachChild(node, visit);
    }
    visit(source);

    function describe(node, group = false) {
        const name = node.name?.getText(source) ?? (ts.isConstructorDeclaration(node) ? 'constructor' : '');
        const start = node.getStart(source);
        if (group) {
            const heritage = (node.heritageClauses || []).map(h => h.getText(source));
            const signature = [name || 'default', ...heritage].join(' ').replace(/\s+/g, ' ').slice(0, 180);
            return { name, line: line(node.name?.getStart(source) ?? start), signature };
        }
        const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : null;
        const from = decorators?.length ? decorators[decorators.length - 1].end : start;
        const arrow = node.initializer && ts.isArrowFunction(node.initializer) ? node.initializer : null;
        const end = arrow?.equalsGreaterThanToken.getStart(source) ?? node.body?.getStart(source)
            ?? (node.initializer ? node.initializer.pos : node.end);
        let signature = text.slice(from, end).trim().replace(/[=;]\s*$/, '').trim().replace(/\s+/g, ' ');
        if (signature.length > 180) signature = signature.slice(0, 179) + '…';
        return {
            name, start, end: node.end, line: line(start), signature,
            hidden: name.startsWith('#') || has(node, ts.SyntaxKind.PrivateKeyword) || has(node, ts.SyntaxKind.ProtectedKeyword),
        };
    }
    for (const node of source.statements) {
        if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) {
            const info = describe(node, true);
            const decorators = ts.getDecorators(node) || [];
            for (const { expression } of decorators) {
                if (ts.isCallExpression(expression) && /(^|\.)ccclass$/.test(expression.expression.getText(source))) {
                    const arg = expression.arguments[0];
                    if (arg && ts.isStringLiteralLike(arg)) info.alias = arg.text;
                }
            }
            info.members = node.members.map(member => describe(member));
            types.push(info);
        } else if ((ts.isFunctionDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name) {
            types.push(describe(node));
        } else if (ts.isVariableStatement(node) && has(node, ts.SyntaxKind.ExportKeyword)) {
            for (const declaration of node.declarationList.declarations) types.push(describe(declaration));
        }
    }
    return { file, types, imports: [...imports], invalid: !!source.parseDiagnostics.length };
}

function scan() {
    const files = new Map();
    function walk(dir) {
        const folder = path.join(root, dir);
        if (fs.lstatSync(folder).isSymbolicLink()) return;
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const file = dir + '/' + entry.name;
            if (entry.isDirectory()) { walk(file); continue; }
            if (!entry.isFile() || !file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
            const full = path.join(root, file);
            const stat = fs.lstatSync(full, { bigint: true });
            if (!stat.isFile()) continue;
            const key = [stat.mtimeNs, stat.ctimeNs, stat.size].join('/');
            let data = cache.get(file);
            if (data?.key !== key) {
                data = { key, ...indexFile(file, fs.readFileSync(full, 'utf8')) };
                cache.set(file, data);
            }
            files.set(file, data);
        }
    }
    walk('assets');
    for (const file of cache.keys()) if (!files.has(file)) cache.delete(file);
    return files;
}

function dependencies(files, target) {
    const result = [];
    for (const { file, imports } of files.values()) {
        for (const spec of imports) {
            const base = spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec)
                : spec.startsWith('db://assets/') ? spec.slice(5) : null;
            const resolved = base && [base, base + '.ts', base + '/index.ts', base.replace(/\.js$/, '.ts')]
                .find(candidate => files.has(candidate));
            if (file === target) result.push('> ' + (resolved || spec));
            else if (resolved === target) result.push('< ' + file);
        }
    }
    return [...new Set(result)].sort().reverse();
}

function code({ component, field, mode = 'api', offset = 0, limit = mode === 'api' ? 35 : mode === 'search' ? 10 : 20 }) {
    if (typeof component !== 'string' || !component.trim()) throw new Error('需要类名、脚本路径或搜索词');
    if (!['api', 'all', 'deps', 'search'].includes(mode) ||
        (field !== undefined && (mode !== 'api' || typeof field !== 'string' || !field.trim()))) {
        throw new Error('code 查询模式或成员名错误');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new Error('offset 需为非负整数，limit 需为 1~50 的整数');
    }
    function page(rows) {
        const items = rows.slice(offset, offset + limit);
        const next = offset + items.length;
        return { items, ...(next < rows.length && { next }) };
    }
    const files = scan();
    if (mode === 'search') {
        const rows = [];
        const keyword = component.toLowerCase();
        const match = name => name?.toLowerCase().includes(keyword);
        for (const { file, types } of files.values()) {
            for (const type of types) {
                const label = type.name || 'default';
                if (match(type.name) || match(type.alias)) rows.push(file + ':' + type.line + ' ' + label);
                for (const item of type.members || []) {
                    if (match(item.name)) rows.push(file + ':' + item.line + ' ' + label + '.' + item.name);
                }
            }
        }
        return page(rows);
    }
    const target = component.replace(/\\/g, '/').replace(/^(db:\/\/|\.\/)/, '');
    const matches = [];
    for (const data of files.values()) {
        const byPath = data.file === target || data.file === target + '.ts';
        const types = byPath ? data.types : data.types.filter(t => t.name === target || t.alias === target);
        if (byPath || types.length) matches.push({ data, types, byPath });
    }
    // 工具脚本可能只有导出函数，无同名类。优先精确类型，其次用文件名。
    if (!matches.length && !target.includes('/')) {
        for (const data of files.values()) {
            const basename = path.posix.basename(data.file);
            if (basename === target || basename === target + '.ts') {
                matches.push({ data, types: data.types, byPath: true });
            }
        }
    }
    if (!matches.length) throw new Error('没有匹配的类型或脚本，请用 search 查名称或指定 assets/...ts');
    if (matches.length > 1) throw new Error('匹配多个脚本，请指定路径：' + matches.slice(0, 8).map(m => m.data.file).join(', '));
    const { data, types, byPath } = matches[0];
    if (!byPath && mode !== 'deps' && types.length > 1 && types.some(type => type.members)) {
        throw new Error('类名或 ccclass 重名，请指定路径：' + data.file);
    }
    const result = { file: data.file };
    if (data.invalid) result.warning = '源码存在语法错误，结果可能不完整';
    if (mode === 'deps') return { ...result, legend: '> 导入，< 被导入', ...page(dependencies(files, data.file)) };
    if (field) {
        const owners = new Set();
        const parts = [];
        for (const type of types) {
            for (const m of type.members || [type]) {
                if (m.name !== field && type.name + '.' + m.name !== field) continue;
                owners.add(type.name);
                parts.push(m);
            }
        }
        if (!parts.length) throw new Error('找不到成员，请先查 all');
        if (owners.size > 1) throw new Error('多个类含此成员，请使用 类名.成员名');
        const text = fs.readFileSync(path.join(root, data.file), 'utf8');
        const body = parts.map((m, i) => {
            const gap = i ? text.slice(parts[i - 1].end, m.start) : '';
            return (gap.trim() ? '\n' : gap) + text.slice(m.start, m.end);
        }).join('');
        // 正文按字符续页，保留原始缩进，避免过长的实现占满上下文。
        let next = Math.min(body.length, offset + 4000);
        if (next < body.length && /[\uD800-\uDBFF]/.test(body[next - 1])) next--;
        const source = body.slice(offset, next);
        return { ...result, line: parts[0].line, source, ...(next < body.length && { next }) };
    }
    const rows = [];
    for (const type of types) {
        rows.push(type.line + ' ' + type.signature);
        for (const item of type.members || []) {
            if (!item.hidden || mode === 'all') rows.push(item.line + ' ' + item.signature);
        }
    }
    return { ...result, ...page(rows) };
}

module.exports = { code };
