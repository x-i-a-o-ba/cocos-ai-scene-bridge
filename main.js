'use strict';
// AI 场景桥：在编辑器主进程里开一个只监听 127.0.0.1 的 HTTP 入口，把请求转成 Creator 官方的
// scene / asset-db / preview 消息。所有修改都走编辑器自身流程（可撤销、会标记场景未保存），
// 不直接改 .scene 文件。连接信息（端口、随机口令）写在 <项目>/temp/ai-scene-bridge.json，
// 只有能读取本工程文件的进程才能调用；浏览器网页拿不到口令。
const { createService } = require('./Service.cjs');
const fs = require('fs');
const path = require('path');
const { createFind } = require('./Find.cjs');
const { createChanges } = require('./Changes.cjs');

const { isDeepStrictEqual } = require('util');
const { findReferences } = require('./AssetReferences.cjs');



const request = (pkg, message, ...args) => Editor.Message.request(pkg, message, ...args);

class BridgeError extends Error {}
const fail = message => { throw new BridgeError(message); };

// ---------- 节点树与路径 ----------
async function readTree() {
    const root = await request('scene', 'query-node-tree');
    if (!root) fail('当前没有打开的场景');
    const byUuid = new Map();
    const components = new Map(); // 组件 uuid → { nodePath, type }
    const visit = (node, parentPath, ambiguous = false) => {
        const nodePath = parentPath === null ? '' : parentPath ? `${parentPath}/${node.name}` : node.name;
        byUuid.set(node.uuid, { node, path: nodePath, ambiguous });
        for (const comp of node.components || []) components.set(comp.value, { nodePath, type: comp.type, extends: comp.extends || [] });
        const children = node.children || [];
        const names = new Set(), repeated = new Set();
        for (const child of children) {
            if (names.has(child.name)) repeated.add(child.name);
            names.add(child.name);
        }
        for (const child of children) visit(child, nodePath, ambiguous || repeated.has(child.name) || child.name.includes('/'));
    };
    visit(root, null);
    return { root, byUuid, components };
}

function resolveNode(tree, nodePath) {
    if (!nodePath && nodePath !== '') fail('缺少节点路径');
    if (nodePath.startsWith('uuid:')) {
        const hit = tree.byUuid.get(nodePath.slice(5));
        if (!hit) fail(`找不到节点 ${nodePath}`);
        return hit.node;
    }
    let current = tree.root;
    const walked = [];
    for (const part of nodePath.split('/').filter(Boolean)) {
        const matches = (current.children || []).filter(child => child.name === part);
        if (!matches.length) {
            const children = current.children || [];
            const names = children.slice(0, 8).map(child => child.name).join('、') +
                (children.length > 8 ? '…共 ' + children.length + ' 个，请用 find 查询' : '') || '（无子节点）';
            fail(`找不到节点 ${[...walked, part].join('/')}；${walked.join('/') || '场景根'} 下有：${names}`);
        }
        if (matches.length > 1) fail(`路径 ${[...walked, part].join('/')} 有 ${matches.length} 个同名节点，请改名或用 uuid:${matches[0].uuid} 指定`);
        current = matches[0];
        walked.push(part);
    }
    return current;
}

const matchesType = (info, type) => info.type === type || (info.extends || []).includes(type);

// ---------- dump 简化与转换 ----------
const PRIMITIVES = new Set(['Number', 'Float', 'Integer', 'Boolean', 'String', 'Enum', 'BitMask']);
const STRUCT_KEYS = {
    'cc.Vec2': ['x', 'y'], 'cc.Vec3': ['x', 'y', 'z'], 'cc.Vec4': ['x', 'y', 'z', 'w'], 'cc.Quat': ['x', 'y', 'z', 'w'],
    'cc.Color': ['r', 'g', 'b', 'a'], 'cc.Size': ['width', 'height'], 'cc.Rect': ['x', 'y', 'width', 'height'],
};
const isRefDump = dump => !STRUCT_KEYS[dump.type] && !PRIMITIVES.has(dump.type)
    && (dump.value == null || (typeof dump.value === 'object' && 'uuid' in dump.value
        && (dump.value.uuid == null || typeof dump.value.uuid === 'string')));
const isPropertyDump = field => field && typeof field === 'object' && typeof field.type === 'string' && 'value' in field;

// 自定义 ccclass 的 value 是一组字段 dump；向量和资源引用有自己的值格式。
function objectFields(dump) {
    if (!dump.value || typeof dump.value !== 'object' || Array.isArray(dump.value)) return [];
    return Object.entries(dump.value).filter(([, field]) => isPropertyDump(field));
}

async function describeRef(tree, uuid) {
    if (!uuid) return null;
    const node = tree.byUuid.get(uuid);
    if (node) return node.path;
    const comp = tree.components.get(uuid);
    if (comp) return `${comp.nodePath}#${comp.type}`;
    const url = await request('asset-db', 'query-url', uuid).catch(() => null);
    return url || `uuid:${uuid}`;
}

async function simplify(tree, dump) {
    if (!dump || typeof dump !== 'object' || !('value' in dump)) return undefined;
    if (dump.isArray) return Promise.all((dump.value || []).map(item => simplify(tree, item)));
    const value = dump.value;
    if (STRUCT_KEYS[dump.type] && value) return Object.fromEntries(STRUCT_KEYS[dump.type].map(k => [k, value[k]]));
    if (isRefDump(dump)) return describeRef(tree, value && value.uuid);
    if (dump.type === 'Enum' && Array.isArray(dump.enumList)) {
        const hit = dump.enumList.find(item => item.value === value);
        return hit ? `${hit.name}（${value}）` : value;
    }
    if (value && typeof value === 'object') {
        const fields = objectFields(dump);
        if (!fields.length) return '（复杂对象）';
        const visible = fields.filter(([key, field]) => !key.startsWith('_') && field.visible !== false);
        return Object.fromEntries(await Promise.all(visible.map(async ([key, field]) => [key, await simplify(tree, field)])));
    }
    return value;
}

async function resolveRefUuid(tree, dump, input) {
    if (input === null || input === '' || input === 'null') return '';
    if (typeof input !== 'string') fail(`${dump.type} 引用需要字符串：节点路径、节点路径#组件类型、db:// 资源地址或 uuid:xxx`);
    if (input.startsWith('uuid:')) {
        const uuid = input.slice(5);
        if (!uuid || (!tree.byUuid.has(uuid) && !tree.components.has(uuid) && !await request('asset-db', 'query-url', uuid))) {
            fail('找不到引用 ' + input);
        }
        return uuid;
    }
    if (input.startsWith('db://')) {
        const uuid = await request('asset-db', 'query-uuid', input);
        if (!uuid) fail(`找不到资源 ${input}`);
        return uuid;
    }
    const [nodePath, compType] = input.split('#');
    const node = resolveNode(tree, nodePath);
    if (dump.type === 'cc.Node' && !compType) return node.uuid;
    const wanted = compType || dump.type;
    const comp = (node.components || []).find(c => matchesType({ type: c.type, extends: c.extends }, wanted));
    if (!comp) fail(`节点 ${nodePath} 上没有 ${wanted} 组件；现有：${(node.components || []).map(c => c.type).join('、') || '无'}`);
    return comp.value;
}

function numeric(input, fieldPath) {
    if ((typeof input !== 'number' && typeof input !== 'string') || String(input).trim() === '' || !Number.isFinite(Number(input))) {
        fail(fieldPath + ' 需要有限数字');
    }
    return Number(input);
}

async function convert(tree, dump, input, fieldPath = dump.type) {
    if (dump.isArray) {
        if (!Array.isArray(input)) fail(`${dump.type} 数组需要传 JSON 数组`);
        const current = dump.value || [];
        const items = [];
        for (const [index, item] of input.entries()) {
            let base = current[index] || dump.elementTypeData;
            if (!base) {
                if (current[0] && objectFields(current[0]).length) fail(`${fieldPath} 缺少新条目的默认字段`);
                base = current[0] || { type: dump.type, value: null };
            }
            items.push(await convert(tree, base, item, `${fieldPath}[${index}]`));
        }
        return { ...dump, value: items };
    }
    const keys = STRUCT_KEYS[dump.type];
    if (keys) {
        let next = input;
        if (Array.isArray(input)) {
            if (!input.length || input.length > keys.length) fail(fieldPath + ' 向量长度不合法');
            next = Object.fromEntries(input.map((value, i) => [keys[i], value]));
        }
        else if (dump.type === 'cc.Color' && typeof input === 'string' && /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(input)) {
            const hex = input.replace('#', '');
            next = { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a: hex.length > 6 ? parseInt(hex.slice(6, 8), 16) : 255 };
        }
        if (!next || typeof next !== 'object') fail(`${dump.type} 需要数组 [${keys.join(', ')}] 或对象`);
        const value = { ...dump.value };
        if (!Object.keys(next).length) fail(fieldPath + ' 需要至少一个分量');
        for (const [key, raw] of Object.entries(next)) {
            if (!keys.includes(key)) fail(fieldPath + ' 没有分量 ' + key);
            const part = numeric(raw, fieldPath + '.' + key);
            if (dump.type === 'cc.Color' && (!Number.isInteger(part) || part < 0 || part > 255)) fail(fieldPath + ' 颜色分量须为 0 到 255 的整数');
            value[key] = part;
        }
        return { ...dump, value };
    }
    if (isRefDump(dump)) return { ...dump, value: { uuid: await resolveRefUuid(tree, dump, input) } };
    const fields = objectFields(dump);
    if (fields.length) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) fail(`${fieldPath} 需要 JSON 对象`);
        const next = { ...dump.value };
        for (const [key, value] of Object.entries(input)) {
            if (!Object.prototype.hasOwnProperty.call(next, key) || !isPropertyDump(next[key])) {
                fail(`${fieldPath} 没有字段 ${key}；可用：${fields.map(([name]) => name).join('、')}`);
            }
            if (next[key].readonly) {
                if (!isDeepStrictEqual(value, await simplify(tree, next[key]))) fail(`${fieldPath}.${key} 是只读字段`);
                continue;
            }
            next[key] = await convert(tree, next[key], value, `${fieldPath}.${key}`);
        }
        return { ...dump, value: next };
    }
    switch (dump.type) {
        case 'Boolean':
            if (![true, false, 'true', 'false', 0, 1].includes(input)) fail(fieldPath + ' 需要 true 或 false');
            return { ...dump, value: input === true || input === 'true' || input === 1 };
        case 'String':
            if (input === null || typeof input === 'object') fail(fieldPath + ' 需要字符串');
            return { ...dump, value: String(input) };
        case 'Enum': {
            const choices = dump.enumList || [];
            if (!choices.length) return { ...dump, value: numeric(input, fieldPath) };
            const hit = choices.find(item => item.name === input || item.value === input ||
                String(item.value) === input || item.name + '（' + item.value + '）' === input);
            if (!hit) fail(fieldPath + ' 枚举可选值：' + choices.map(item => item.name).join('、'));
            return { ...dump, value: hit.value };
        }
        default: {
            const number = numeric(input, fieldPath);
            if (dump.type === 'Integer' && !Number.isInteger(number)) fail(fieldPath + ' 需要整数');
            if (Number.isFinite(dump.min) && number < dump.min) fail(fieldPath + ' 最小值为 ' + dump.min);
            if (Number.isFinite(dump.max) && number > dump.max) fail(fieldPath + ' 最大值为 ' + dump.max);
            return { ...dump, value: number };
        }
    }
}

// ---------- 节点信息 ----------
const HIDDEN_PROPS = new Set(['uuid', 'name', 'enabled', 'node', '_name', '_objFlags', '__scriptAsset', '__prefab', '_enabled']);

async function describeNode(tree, uuid) {
    const dump = await request('scene', 'query-node', uuid);
    const entry = tree.byUuid.get(uuid);
    const val = key => dump[key] && dump[key].value;
    const comps = [];
    for (const comp of dump.__comps__ || []) {
        const props = {}, labels = {};
        for (const [key, prop] of Object.entries(comp.value || {})) {
            if (HIDDEN_PROPS.has(key) || key.startsWith('_') || !prop || prop.visible === false) continue;
            props[key] = await simplify(tree, prop);
            // 引擎组件的 displayName 是 i18n 键，不是可读中文，略过。
            if (prop.displayName && prop.displayName !== key && !String(prop.displayName).startsWith('i18n:')) labels[key] = prop.displayName;
        }
        comps.push({ type: comp.type, enabled: comp.value && comp.value.enabled ? comp.value.enabled.value : undefined, props, labels });
    }
    return {
        path: entry ? entry.path : `uuid:${uuid}`, uuid, active: val('active'),
        position: val('position'), rotation: val('rotation'), scale: val('scale'), layer: val('layer'),
        children: ((entry && entry.node.children) || []).map(child => child.name),
        components: comps,
    };
}

function compactTree(node, depth) {
    const out = { name: node.name, active: node.active, components: (node.components || []).map(c => c.type) };
    if (!out.components.length) delete out.components;
    if (node.active !== false) delete out.active;
    if (node.children && node.children.length) out.children = depth > 0 ? node.children.map(child => compactTree(child, depth - 1)) : `${node.children.length} 个子节点`;
    return out;
}

// 3.8.8 在仅切换 active 时可能一直返回干净。记录本插件的写入，手动保存后由文件变更释放保护。
let pending = null;
function diskRevision(scene) {
    if (!scene?.startsWith('db://assets/') || !scene.endsWith('.scene')) return null;
    try {
        const stat = fs.statSync(path.join(Editor.Project.path, scene.slice(5)), { bigint: true });
        return stat.mtimeNs + '/' + stat.size;
    } catch { return null; }
}

async function editorStatus() {
    const sceneUuid = await request('scene', 'query-current-scene').catch(() => null);
    return {
        project: Editor.Project.path,
        scene: sceneUuid ? await request('asset-db', 'query-url', sceneUuid).catch(() => sceneUuid) : null,
        dirty: await request('scene', 'query-dirty').catch(() => null),
    };
}

async function recordWrite() {
    const state = await editorStatus();
    const revision = diskRevision(state.scene);
    if (revision !== null) pending = { scene: state.scene, revision };
}

async function sceneStatus() {
    const state = await editorStatus();
    if (pending && state.scene && pending.scene !== state.scene) pending = null;
    if (!pending || state.dirty !== false || !state.scene) return state;
    const revision = diskRevision(state.scene);
    if (revision !== null && revision !== pending.revision) {
        pending = null;
        return state;
    }
    return { ...state, dirty: true, dirtySource: 'bridge' };
}

async function findComponentIndex(uuid, type, cached) {
    const dump = cached || await request('scene', 'query-node', uuid);
    const comps = dump.__comps__ || [];
    const index = comps.findIndex(c => c.type === type || (c.extends || []).includes(type));
    return { dump, comps, index };
}

// ---------- 操作 ----------
async function prepareSet({ path: nodePath, target = 'node', prop, value }, tree, cache) {
    if (!prop) fail('缺少属性名');
    tree ||= await readTree();
    const node = resolveNode(tree, nodePath);
    const nodeDump = cache?.get(node.uuid) || await request('scene', 'query-node', node.uuid);
    cache?.set(node.uuid, nodeDump);
    let dump, dumpPath;
    if (target === 'node') {
        dump = nodeDump[prop];
        dumpPath = prop;
        if (!dump) fail(`节点属性没有 ${prop}；可用：name、active、position、rotation、scale、layer`);
    } else {
        const { comps, index } = await findComponentIndex(node.uuid, target, nodeDump);
        if (index < 0) fail(`节点 ${nodePath} 上没有 ${target}；现有：${comps.map(c => c.type).join('、') || '无'}`);
        dump = comps[index].value[prop];
        dumpPath = `__comps__.${index}.${prop}`;
        if (!dump) {
            const names = Object.keys(comps[index].value).filter(k => !HIDDEN_PROPS.has(k) && !k.startsWith('_'));
            fail(`${target} 没有属性 ${prop}；可用：${names.join('、')}`);
        }
    }
    const field = target === 'node' ? prop : target + '.' + prop;
    if (!isPropertyDump(dump) || dump.readonly) fail(nodePath + ' 字段不可写：' + field);
    const next = await convert(tree, dump, value, nodePath + ' ' + field);
    return { uuid: node.uuid, path: dumpPath, dump, next, field, tree, nodePath };
}

async function writeProperty(change) {
    const { uuid, path, next, field } = change;
    const ok = await request('scene', 'set-property', { uuid, path, dump: next });
    if (ok === false) fail('编辑器拒绝修改 ' + field);
    const fresh = await request('scene', 'query-node', uuid);
    const parts = path.split('.');
    const raw = parts.length === 1 ? fresh[path] : fresh.__comps__[Number(parts[1])].value[parts[2]];
    const tree = await readTree();
    return { path: tree.byUuid.get(uuid)?.path, [field]: await simplify(tree, raw) };
}

function batchSet(step) {
    const dot = step.field.lastIndexOf('.');
    return {
        path: step.path, value: step.value,
        target: dot < 0 ? 'node' : step.field.slice(0, dot),
        prop: step.field.slice(dot + 1),
    };
}

// 先创建结构，再一次校验全部字段。只记录本批创建的对象和改动前的原始 dump。
async function applyBatch({ scene, steps, dryRun = false }) {
    if (!Array.isArray(steps) || !steps.length || typeof dryRun !== 'boolean') fail('需要非空 steps 数组和布尔型 dryRun');
    const state = await sceneStatus();
    if (!scene || scene !== state.scene || state.dirty == null) fail('请先用 context 核对当前场景和未保存状态');
    if (!dryRun && state.dirty) fail('当前场景有未保存修改，不能开始批量操作');
    for (const [index, step] of steps.entries()) {
        const valid = typeof step?.path === 'string' && step.path && (
            (step.op === 'set' && typeof step.field === 'string' && step.field && 'value' in step) ||
            (step.op === 'create' && typeof step.name === 'string' && step.name && !step.name.includes('/') &&
                (!step.components || (Array.isArray(step.components) && step.components.every(c => typeof c === 'string' && c)))) ||
            (step.op === 'add' && typeof step.component === 'string' && step.component)
        );
        if (!valid) fail('第 ' + (index + 1) + ' 项需要合法的 create、add 或 set 参数');
        if (dryRun && step.op !== 'set') fail('差异预览只支持已有节点的 set');
    }
    const undo = [];
    const result = [];
    const changes = [];
    const seen = new Set();
    let index = 0;
    const assertScene = async () => {
        if ((await sceneStatus()).scene !== scene) fail('当前场景已切换');
    };
    try {
        for (const [i, step] of steps.entries()) {
            index = i;
            if (step.op === 'set') continue;
            await assertScene();
            if (step.op === 'create') {
                const node = await ops.create({ parent: step.path, name: step.name, prefab: step.prefab }, undo);
                for (const component of step.components || []) await ops['add-component']({ path: 'uuid:' + node.uuid, component });
                result[i] = { created: node.path, uuid: node.uuid };
            } else {
                const node = resolveNode(await readTree(), step.path);
                const before = await findComponentIndex(node.uuid, step.component);
                if (before.index >= 0) fail(step.path + ' 已有组件 ' + step.component);
                const existing = new Set(before.comps.map(c => c.value.uuid.value));
                try {
                    await ops['add-component']({ path: step.path, component: step.component });
                } finally {
                    await assertScene();
                    const current = await request('scene', 'query-node', node.uuid);
                    for (const comp of current.__comps__) {
                        const uuid = comp.value.uuid.value;
                        if (uuid && !existing.has(uuid)) undo.push(() => request('scene', 'remove-component', { uuid }));
                    }
                }
                result[i] = { path: step.path, added: step.component };
            }
        }
        // 仅本批预检复用。结构操作已结束，实际写入仍逐项回读。
        const cache = new Map();
        const tree = steps.some(step => step.op === 'set') ? await readTree() : null;
        for (const [i, step] of steps.entries()) {
            if (step.op !== 'set') continue;
            index = i;
            const change = await prepareSet(batchSet(step), tree, cache);
            const key = change.uuid + '/' + change.path;
            if (seen.has(key)) fail('同一字段不能重复修改：' + step.field);
            seen.add(key);
            if (dryRun) {
                result[i] = { path: step.path, field: step.field,
                    before: await simplify(change.tree, change.dump), after: await simplify(change.tree, change.next) };
            } else changes.push({ i, change });
        }
        for (const { i, change } of changes) {
            index = i;
            await assertScene();
            const { uuid, path, dump } = change;
            undo.push(() => request('scene', 'set-property', { uuid, path, dump }));
            result[i] = await writeProperty(change);
        }
        return { scene, dryRun, result };
    } catch (error) {
        const errors = [];
        for (const restore of undo.reverse()) {
            try {
                await assertScene();
                if (await restore() === false) errors.push('编辑器拒绝恢复');
            } catch (e) { errors.push(e.message); }
        }
        const recovery = errors.length ? '请核对未恢复的改动：' + errors.join('、') : '已撤回本批写入';
        fail('第 ' + (index + 1) + ' 项失败：' + error.message + (undo.length ? '。' + recovery : ''));
    }
}

const changes = createChanges(createFind({
    readTree, resolveNode, simplify, isPropertyDump, queryNode: uuid => request('scene', 'query-node', uuid),
}), sceneStatus);

const ops = {
    find: changes.find,
    diff: changes.diff,
    async status() { return sceneStatus(); },

    async doctor() {
        const state = service.details();
        return { ...state, busy: Math.max(0, state.busy - 1), ...await sceneStatus() };
    },

    async selection() {
        const selected = Editor.Selection.getSelected('node');
        if (!selected.length) return [];
        const tree = await readTree();
        return selected.filter(uuid => tree.byUuid.has(uuid)).map(uuid => {
            const entry = tree.byUuid.get(uuid);
            return { path: entry.path, uuid, components: (entry.node.components || []).map(comp => comp.type) };
        });
    },

    async context() {
        const status = await sceneStatus();
        const tree = await readTree();
        const issues = [];
        const entry = nodePath => {
            try { return resolveNode(tree, nodePath); }
            catch (error) {
                if (!(error instanceof BridgeError)) throw error;
                issues.push(error.message);
                return null;
            }
        };
        const game = entry('ManagerRoot/Game');
        const ui = entry('UIRoot');
        const gameComponents = (game?.components || []).map(component => component.type);
        if (game && !gameComponents.includes('GameBootstrap')) issues.push('ManagerRoot/Game 缺少 GameBootstrap');
        let enableFailure = null;
        if (ui) {
            const { comps, index } = await findComponentIndex(ui.uuid, 'UiMainl');
            const value = comps[index]?.value?.enableFailure?.value;
            if (typeof value === 'boolean') enableFailure = value;
            else issues.push('无法读取 UIRoot/UiMainl.enableFailure');
        }
        const roots = (tree.root.children || []).map(node => node.name);
        return { ...status, roots, gameComponents, enableFailure, ...(issues.length ? { issues } : {}) };
    },

    async tree({ path: nodePath = '', depth = 3 }) {
        const tree = await readTree();
        const node = nodePath ? resolveNode(tree, nodePath) : tree.root;
        return nodePath ? compactTree(node, depth) : (node.children || []).map(child => compactTree(child, depth - 1));
    },

    async node({ path: nodePath, field }) {
        const tree = await readTree();
        const node = resolveNode(tree, nodePath);
        if (!field) return describeNode(tree, node.uuid);
        const dot = typeof field === 'string' ? field.lastIndexOf('.') : -1;
        if (dot <= 0 || dot === field.length - 1) fail('字段写法：--field 组件类型.属性');
        const { comps, index } = await findComponentIndex(node.uuid, field.slice(0, dot));
        const prop = comps[index]?.value?.[field.slice(dot + 1)];
        if (!isPropertyDump(prop)) fail(`${nodePath} 找不到字段 ${field}`);
        const result = { path: nodePath, field, value: await simplify(tree, prop) };
        if (prop.isArray && prop.elementTypeData) result.itemDefault = await simplify(tree, prop.elementTypeData);
        return result;
    },

    async create({ parent, name, components = [], prefab }, undo) {
        if (!name) fail('缺少节点名');
        let tree = await readTree();
        const parentNode = resolveNode(tree, parent || '');
        if ((parentNode.children || []).some(child => child.name === name)) fail(`${parent || '场景根'} 下已有同名节点 ${name}，路径会不唯一`);
        const options = { parent: parentNode.uuid, name };
        if (prefab) {
            options.assetUuid = await request('asset-db', 'query-uuid', prefab);
            if (!options.assetUuid) fail(`找不到预制体 ${prefab}`);
        }
        const created = await request('scene', 'create-node', options);
        const uuid = Array.isArray(created) ? created[0] : created;
        if (!uuid) fail('创建节点失败');
        if (undo) undo.push(() => request('scene', 'remove-node', { uuid }));
        const current = await request('scene', 'query-node', uuid);
        if (current.name && current.name.value !== name) await request('scene', 'set-property', { uuid, path: 'name', dump: { ...current.name, value: name } });
        for (const component of components) await ops['add-component']({ path: `uuid:${uuid}`, component });
        tree = await readTree();
        return describeNode(tree, uuid);
    },

    async remove({ path: nodePath }) {
        const tree = await readTree();
        const node = resolveNode(tree, nodePath);
        if (node === tree.root) fail('不能删除场景根');
        await request('scene', 'remove-node', { uuid: node.uuid });
        return { removed: nodePath };
    },

    async move({ path: nodePath, parent, keepWorldTransform = true }) {
        const tree = await readTree();
        const node = resolveNode(tree, nodePath);
        const target = resolveNode(tree, parent || '');
        if ((target.children || []).some(child => child.name === node.name && child.uuid !== node.uuid)) fail(`${parent || '场景根'} 下已有同名节点 ${node.name}`);
        await request('scene', 'set-parent', { parent: target.uuid, uuids: [node.uuid], keepWorldTransform });
        return describeNode(await readTree(), node.uuid);
    },

    async 'add-component'({ path: nodePath, component }) {
        if (!component) fail('缺少组件类型');
        const tree = await readTree();
        const node = resolveNode(tree, nodePath);
        await request('scene', 'create-component', { uuid: node.uuid, component });
        const { index } = await findComponentIndex(node.uuid, component);
        if (index < 0) fail(`没能添加组件 ${component}：确认类名正确、脚本已保存并被 Creator 编译（可先运行 refresh）`);
        return describeNode(await readTree(), node.uuid);
    },

    async 'remove-component'({ path: nodePath, component }) {
        const tree = await readTree();
        const node = resolveNode(tree, nodePath);
        const { comps, index } = await findComponentIndex(node.uuid, component);
        if (index < 0) fail(`节点 ${nodePath} 上没有 ${component}；现有：${comps.map(c => c.type).join('、') || '无'}`);
        await request('scene', 'remove-component', { uuid: comps[index].value.uuid.value });
        return describeNode(await readTree(), node.uuid);
    },

    async set(args) { return writeProperty(await prepareSet(args)); },
    async batch(args) { return applyBatch(args); },

    async save({ scene } = {}) {
        if (scene !== undefined && (await sceneStatus()).scene !== scene) fail('当前场景已切换，未保存');
        const saved = await request('scene', 'save-scene');
        if (saved === false) fail('编辑器未完成保存，请核对场景');
        pending = null;
        return sceneStatus();
    },

    async open({ scene }) {
        const status = await sceneStatus();
        if (status.dirty == null) fail('无法确认当前场景是否有未保存改动，请稍后重试 open');
        if (status.dirty) fail(`当前场景 ${status.scene} 有未保存改动；请先确认后 save，不要丢弃用户的改动`);
        const uuid = await request('asset-db', 'query-uuid', scene);
        if (!uuid) fail(`找不到场景 ${scene}`);
        await request('scene', 'open-scene', uuid);
        return sceneStatus();
    },

    async 'copy-asset'({ from, to }) {
        if (!from || !to) fail('需要 from 和 to 两个 db:// 地址');
        if (await request('asset-db', 'query-uuid', to)) fail(`${to} 已存在，不覆盖`);
        const info = await request('asset-db', 'copy-asset', from, to);
        if (!info) fail(`复制失败：${from} → ${to}`);
        return { from, to, uuid: info.uuid };
    },

    // 改名 / 移动资源：由资源库执行，.meta 与 UUID 保持不变，场景和预制体引用不断。
    async 'move-asset'({ from, to }) {
        if (!from || !to) fail('需要 from 和 to 两个 db:// 地址');
        if (!(await request('asset-db', 'query-uuid', from))) fail(`${from} 不存在`);
        if (await request('asset-db', 'query-uuid', to)) fail(`${to} 已存在，不覆盖`);
        const uuid = await request('asset-db', 'query-uuid', from);
        await request('asset-db', 'move-asset', from, to);
        const moved = await request('asset-db', 'query-url', uuid);
        if (moved !== to) fail(`移动未生效：${from} 现在位于 ${moved}`);
        return { from, to, uuid };
    },

    async refs({ url }) {
        if (typeof url !== 'string' || !url.startsWith('db://assets/') || url.includes('\\') ||
            url.slice(12).split('/').some(p => !p || p === '..' || p === '.')) {
            fail('需要 db://assets/ 下的地址');
        }
        const target = await request('asset-db', 'query-path', url);
        if (!target || !fs.existsSync(target)) fail('找不到资源 ' + url);
        if (await request('asset-db', 'query-url', await request('asset-db', 'query-uuid', url)) !== url) fail('请使用资源的准确地址');
        try { return { url, users: findReferences(Editor.Project.path, target) }; }
        catch (error) { fail('引用检查失败：' + error.message); }
    },

    async 'delete-asset'({ url }) {
        const { users } = await ops.refs({ url });
        if (users.length) fail(url + ' 仍被引用，未删除：' + users.join('、'));
        const current = await sceneStatus();
        if (!current.scene?.startsWith('db://assets/') || current.dirty !== false) fail('当前场景有未保存修改或状态未知，无法核对全部引用');
        if (current.scene === url || current.scene.startsWith(url + '/')) fail('不能删除当前打开的场景');
        await request('asset-db', 'delete-asset', url);
        if (await request('asset-db', 'query-uuid', url)) fail('删除未生效：' + url);
        return { deleted: url };
    },

    async refresh({ url = 'db://assets' }) {
        await request('asset-db', 'refresh-asset', url);
        return { refreshed: url };
    },

    async 'preview-url'() {
        return { url: await request('preview', 'query-preview-url') };
    },

    async components({ keyword = '' }) {
        const list = await request('scene', 'query-components');
        return (list || []).map(c => c.name || c.cid || c).filter(name => typeof name === 'string' && name.toLowerCase().includes(keyword.toLowerCase()));
    },
};

const service = createService(ops, recordWrite);
exports.methods = service.methods;
exports.load = service.load;
exports.unload = () => { pending = null; changes.clear(); service.unload(); };
