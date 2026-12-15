'use strict';
const { fingerprint } = require('./Changes.cjs');

// 先在同一份节点树上过滤、分页，再按需读取命中页的节点。只返回指定值。
function createFind({ readTree, resolveNode, simplify, queryNode, isPropertyDump }) {
    function fieldValue(dump, field) {
        const dot = field.lastIndexOf('.');
        const type = dot < 0 ? '' : field.slice(0, dot);
        const key = field.slice(dot + 1);
        const match = /^([^\[\]]+)(?:\[(\d+)\])?$/.exec(key);
        if (!match) throw new Error('字段格式错误：' + field);
        let source = dump;
        if (type) {
            const comps = (dump.__comps__ || []).filter(c => c.type === type);
            if (comps.length > 1) throw new Error('同节点有多个 ' + type + '，请用 node 核对');
            source = comps[0]?.value;
        }
        const prop = source?.[match[1]];
        if (!isPropertyDump(prop)) return;
        if (match[2] === undefined) return prop;
        if (prop.isArray) return prop.value?.[Number(match[2])];
    }

    return async function find({ keyword = '', component = '', path, under, selected = false,
        fields = [], limit = 10, offset = 0 } = {}, snapshot) {
        if (![keyword, component, path ?? '', under ?? ''].every(s => typeof s === 'string') ||
            typeof selected !== 'boolean' || [path, under, selected].filter(Boolean).length > 1) {
            throw new Error('path、under、selected 只能指定一个查询范围');
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0) {
            throw new Error('limit 应为 1~50 的整数，offset 为非负整数');
        }
        if (!Array.isArray(fields) || fields.length > 16 || fields.some(f => typeof f !== 'string' || !f.trim())) {
            throw new Error('fields 最多指定 16 个非空字段');
        }
        const tree = await readTree();
        if (snapshot) snapshot.root = tree.root.uuid;
        // 指定节点/子树后用 UUID 跟随原节点。节点消失时不能误把全场当成范围。
        const scope = snapshot?.anchor ? tree.byUuid.get(snapshot.anchor)?.node :
            path || under ? resolveNode(tree, path || under) : tree.root;
        if (!scope) return { total: 0, rows: [] };
        if (snapshot && (path || under)) snapshot.anchor = scope.uuid;
        const selection = selected && new Set(Editor.Selection.getSelected('node'));
        const needle = keyword.toLowerCase();
        const page = [];
        let total = 0;
        function visit(node) {
            const comps = node.components || [];
            if (node !== tree.root && (!selection || selection.has(node.uuid)) &&
                (!component || comps.some(c => c.type === component)) &&
                (!needle || node.name.toLowerCase().includes(needle) ||
                    comps.some(c => c.type.toLowerCase().includes(needle)))) {
                if (snapshot || (total >= offset && page.length < limit)) page.push(node);
                total++;
            }
            if (!path) for (const child of node.children || []) visit(child);
        }
        visit(scope);
        const needsDump = fields.some(field => field !== 'uuid' && field !== 'components');
        const max = needsDump ? 50 : 5000;
        if (snapshot && total > max) throw new Error('跟踪范围超过 ' + max + ' 个节点，请用 --under 或 --component 缩小范围');
        const rows = [];
        let bytes = 0;
        for (const node of page) {
            const entry = tree.byUuid.get(node.uuid);
            const row = { path: entry.path };
            if (entry.ambiguous) row.uuid = node.uuid;
            const hashes = Object.create(null);
            if (!fields.length) {
                row.components = (node.components || []).map(c => c.type);
                if (snapshot && node.active === false) row.active = false;
            } else {
                const dump = needsDump && await queryNode(node.uuid);
                if (needsDump && !dump) throw new Error('节点已变更，请重查');
                for (const field of new Set(fields)) {
                    if (field === 'uuid') { row.uuid = node.uuid; continue; }
                    if (field === 'components') { row.components = (node.components || []).map(c => c.type); continue; }
                    const prop = component && !field.includes('.') && !['name', 'active', 'position', 'rotation', 'scale', 'layer'].includes(field)
                        ? fieldValue(dump, component + '.' + field) : fieldValue(dump, field);
                    if (!prop) { (row.missing ||= []).push(field); continue; }
                    if (snapshot) hashes[field] = fingerprint(prop.value);
                    // 配置表可能很大，按索引读取整行。全表仍使用 node --field。
                    if (prop.isArray) { row[field] = { length: prop.value?.length || 0 }; continue; }
                    const value = await simplify(tree, prop);
                    const size = JSON.stringify(value)?.length;
                    row[field] = size > 512 ? { omitted: true, chars: size } : value;
                }
            }
            if (snapshot) {
                bytes += Buffer.byteLength(JSON.stringify(row));
                if (bytes > 1024 * 1024) throw new Error('跟踪结果超过 1 MB，请缩小范围');
                snapshot.rows.set(node.uuid, { row, hashes });
            }
            rows.push(row);
        }
        const visible = snapshot ? rows.slice(offset, offset + limit) : rows;
        const next = offset + visible.length;
        return { total, rows: visible, ...(next < total ? { next } : {}) };
    };
}

module.exports = { createFind };
