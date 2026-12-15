'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { parentPort, workerData } = require('worker_threads');

let pattern, ranks;
function loadRanks() {
    const data = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'O200k.gz')));
    const end = data.indexOf(10);
    pattern = new RegExp(data.toString('utf8', 0, end), 'gu');
    const map = new Map();
    // 用 latin1 将每个字节映射到一个字符，UTF-8 多字节字符也可以在任意字节处分词。
    for (let offset = end + 1; offset < data.length;) {
        const length = data[offset++];
        map.set(data.toString('latin1', offset, offset + length), map.size);
        offset += length;
    }
    if (map.size !== 199998) throw new Error('o200k_base 词表不完整');
    ranks = map;
}

function pieceCount(bytes) {
    if (ranks.has(bytes)) return 1;
    let parts = bytes.split('');
    while (parts.length > 1) {
        let best = Infinity;
        for (let i = 1; i < parts.length; i++) {
            const rank = ranks.get(parts[i - 1] + parts[i]);
            if (rank < best) best = rank;
        }
        if (best === Infinity) break;
        // 同一优先级从左到右合并。新形成的词只可能具有更大的 rank。
        const merged = [];
        for (let i = 0; i < parts.length; i++) {
            if (i + 1 < parts.length && ranks.get(parts[i] + parts[i + 1]) === best) {
                merged.push(parts[i] + parts[++i]);
            } else merged.push(parts[i]);
        }
        parts = merged;
    }
    return parts.length;
}

function count(text) {
    if (!ranks) loadRanks();
    let total = 0;
    for (const [word] of text.matchAll(pattern)) {
        const bytes = Buffer.from(word).toString('latin1');
        // 限制无断点的长串（如内嵌资源）单次合并开销。
        for (let i = 0; i < bytes.length; i += 512) total += pieceCount(bytes.slice(i, i + 512));
    }
    return total;
}

function measure(request, response) {
    try { return { request: count(request), response: count(response) }; }
    catch { return null; }
}

if (parentPort && workerData === 'ai-scene-bridge:tokens') {
    parentPort.on('message', ({ id, request, response }) => {
        parentPort.postMessage({ id, tokens: measure(request, response) });
    });
}
module.exports = { measure };
