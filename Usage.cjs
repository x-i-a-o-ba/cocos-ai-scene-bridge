'use strict';
const path = require('path');
const { Worker } = require('worker_threads');

function createUsage() {
    let worker, sequence = 0;
    const pending = new Map();
    const history = [];
    const totals = { calls: 0, request: 0, response: 0, missing: 0 };

    function settle(id, tokens) {
        const row = pending.get(id);
        if (!row) return;
        pending.delete(id);
        row.tokens = tokens;
        if (!tokens) { totals.missing++; return; }
        totals.request += tokens.request;
        totals.response += tokens.response;
    }

    function stop() {
        const old = worker;
        worker = null;
        old?.terminate().catch(() => {});
        for (const id of pending.keys()) settle(id, null);
    }

    function start() {
        const thread = new Worker(path.join(__dirname, 'TokenCounter.cjs'), { workerData: 'ai-scene-bridge:tokens' });
        worker = thread;
        thread.on('message', ({ id, tokens }) => settle(id, tokens));
        thread.on('error', () => { if (worker === thread) stop(); });
        thread.on('exit', () => { if (worker === thread) stop(); });
        thread.unref();
    }

    function add(row) {
        totals.calls++;
        history.unshift(row);
        if (history.length > 12) history.pop();
        pending.set(++sequence, row);
        return sequence;
    }

    // 只在本机后台分词，统计失败不影响命令返回。历史记录只保留数字和操作元数据。
    function record(row, request, response) {
        const id = add(row);
        try {
            if (pending.size > 32 || request.length + response.length > 2 * 1024 * 1024) return settle(id, null);
            if (!worker) start();
            worker.postMessage({ id, request, response });
        } catch { settle(id, null); }
    }

    function code({ ok, ms, tokens }) {
        const valid = value => Number.isSafeInteger(value) && value >= 0 && value <= 2 * 1024 * 1024;
        if (typeof ok !== 'boolean' || !valid(ms) || (tokens !== null &&
            (!valid(tokens?.request) || !valid(tokens?.response)))) return false;
        const id = add({ op: 'code', ok, write: false, ms, time: Date.now() - ms });
        settle(id, tokens && { request: tokens.request, response: tokens.response });
        return true;
    }

    function reset() {
        pending.clear();
        history.length = 0;
        totals.calls = totals.request = totals.response = totals.missing = 0;
    }

    function snapshot() {
        return { history: history.slice(), usage: { ...totals, pending: pending.size } };
    }
    return { record, code, snapshot, reset, close() { stop(); reset(); } };
}
module.exports = { createUsage };
