'use strict';

const { randomBytes, createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');

const MAX_RECORDS = 12;
const MAX_AGE = 30 * 60 * 1000;
const PAGE_SIZE = 20;

// 对被折叠的值和引用比较完整内容，不在快照内驻留 Inspector 原始数据。
function fingerprint(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('base64');
}

function compare(before, after) {
    const changes = [];
    for (const [id, old] of before) {
        if (!after.has(id)) changes.push({ removed: old.row.path, uuid: id });
    }
    for (const [id, { row, hashes }] of after) {
        const old = before.get(id);
        if (!old) {
            changes.push({ added: row });
            continue;
        }
        const delta = {};
        if (row.path !== old.row.path) delta.from = old.row.path;
        // missing 为现有全部缺失字段，空数组表示此前缺失的字段已恢复。
        for (const key of Object.keys(row)) {
            if (key === 'path' || key === 'uuid') continue;
            if (hashes[key] !== old.hashes[key] || !isDeepStrictEqual(row[key], old.row[key])) {
                delta[key] = row[key];
            }
        }
        if (old.row.missing && !row.missing) delta.missing = [];
        // 结构查询默认省略 active=true，重新启用仍要明确回报。
        if (old.row.active === false && !('active' in row) && !('active' in old.hashes)) delta.active = true;
        if (old.row.uuid && !row.uuid) delta.uuid = id;
        if (Object.keys(delta).length || row.uuid !== old.row.uuid) {
            changes.push({ path: row.path, ...(row.uuid ? { uuid: row.uuid } : {}), ...delta });
        }
    }
    return changes;
}

function createChanges(query, status) {
    const records = new Map();
    function remember(record) {
        if (records.size >= MAX_RECORDS) records.delete(records.keys().next().value);
        const id = randomBytes(5).toString('hex');
        records.set(id, { ...record, touched: Date.now() });
        return id;
    }

    async function capture(args, previous) {
        const start = await status();
        if (!start.scene || start.dirty == null) throw new Error('无法确认当前场景和保存状态');
        if (previous && start.scene !== previous.scene) throw new Error('已切换场景，请重新 find --track');
        const snapshot = { scene: start.scene, dirty: start.dirty, args, anchor: previous?.anchor, rows: new Map() };
        const output = await query(args, snapshot);
        const end = await status();
        if (end.scene !== start.scene || end.dirty !== start.dirty ||
            (previous && snapshot.root !== previous.root)) {
            throw new Error('场景或保存状态已变，请重新 find --track');
        }
        return { snapshot, output };
    }

    function page(id, record, offset) {
        const next = offset + PAGE_SIZE;
        return {
            since: id, dirty: record.dirty, changes: record.changes.slice(offset, next),
            ...(next < record.changes.length ? { more: id + ':' + next } : {}),
        };
    }

    async function find(args) {
        if (args.track === undefined || args.track === false) return query(args);
        if (args.track !== true) throw new Error('track 需要布尔值');
        const { snapshot, output } = await capture(args);
        return { ...output, since: remember(snapshot), dirty: snapshot.dirty };
    }

    async function diff({ since }) {
        const match = typeof since === 'string' && /^([a-f0-9]{10})(?::([1-9]\d*))?$/.exec(since);
        const id = match?.[1];
        const previous = records.get(id);
        if (!previous || Date.now() - previous.touched >= MAX_AGE) {
            records.delete(id);
            throw new Error('跟踪编号无效或已过期，请重新 find --track');
        }
        records.delete(id);
        previous.touched = Date.now();
        records.set(id, previous);
        if (match[2]) {
            const offset = Number(match[2]);
            if (offset % PAGE_SIZE || !(offset < previous.changes?.length)) throw new Error('无效的分页编号');
            if ((await status()).scene !== previous.scene) throw new Error('已切换场景，请重新 find --track');
            return page(id, previous, offset);
        }
        const { snapshot } = await capture(previous.args, previous);
        snapshot.changes = compare(previous.rows, snapshot.rows);
        if (!snapshot.changes.length && previous.dirty === snapshot.dirty) return { unchanged: true };
        return page(remember(snapshot), snapshot, 0);
    }

    return { find, diff, clear: () => records.clear() };
}

module.exports = { createChanges, fingerprint };
