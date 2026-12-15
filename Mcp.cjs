'use strict';
// MCP stdio：一行一条 JSON-RPC。每次调用重新读取本工程的端口，编辑器重开无需更新配置。
const readline = require('readline');
const { scene } = require('./Scene.cjs');
const { version } = require('./package.json');

const str = { type: 'string', minLength: 1 };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tools = [];
const handlers = new Map();
function tool(name, description, inputSchema, op, write = false) {
    tools.push({ name, description, inputSchema, annotations: { readOnlyHint: !write, openWorldHint: false } });
    handlers.set(name, typeof op === 'string' ? args => scene(op, args) : op);
}
const page = { type: 'integer' };
const mode = { enum: ['api', 'all', 'deps', 'search'], type: 'string' };
const findProps = {
    keyword: str, component: str, path: str, under: str, selected: { type: 'boolean' }, track: { type: 'boolean' },
    fields: { type: 'array', items: str }, limit: page, offset: page,
};
tool('cocos_find', '按节点或组件搜索。component 精确匹配时 fields 可省略组件名，数组用 [0] 取行。path/under/selected 选一。offset 传 next 续查。', schema(findProps), 'find');
tool('cocos_diff', 'find 带 track 后传 since 查变化，未变复用，more 续页。', schema({ since: str }, ['since']), 'diff');
tool('cocos_context', '先核对工程、场景、未保存状态、根节点及试玩入口。普通工程可忽略试玩专用节点提示。', schema({}), 'context');
tool('cocos_code', '本地查 TS。component 传类名或 assets 路径，默认公开接口，field 只读该成员。all 含私有，deps 查导入关系，search 时 component 传关键词。offset 接 next。',
    schema({ component: str, field: str, mode, offset: page, limit: page }, ['component']), args => require('./Code.cjs').code(args));
tool('cocos_selection', '获取编辑器当前选中节点的路径、UUID 和组件。', schema({}), 'selection');
tool('cocos_tree', '查看节点树，path 留空表示场景根。', schema({ path: str, depth: { type: 'integer', minimum: 0, maximum: 12 } }), 'tree');
tool('cocos_node', '读取节点及组件参数，field 可写为 组件名.属性。', schema({ path: str, field: str }, ['path']), 'node');
tool('cocos_components', '查询已编译的组件类型。', schema({ keyword: str }), 'components');
tool('cocos_refs', '查询 db://assets/ 资源的静态引用。', schema({ url: str }, ['url']), 'refs');
tool('cocos_preview', '查询当前工程预览地址。', schema({}), 'preview-url');
tool('cocos_refresh', '重新导入工程中的脚本或资源。', schema({ url: { type: 'string', pattern: '^db://assets(/|$)' } }), async ({ url = 'db://assets' }) => {
    if (typeof url !== 'string' || !/^db:\/\/assets(\/|$)/.test(url) || url.includes('\\') || url.split('/').includes('..')) {
        throw new Error('需要本工程 db://assets 下的地址');
    }
    return scene('refresh', { url });
}, true);

let pendingScene = null;
tool('cocos_batch', '批量操作，要求场景地址与当前场景相同。先创建和挂载，再设置字段。dryRun 为 true 时只预览现有字段。不会保存。', schema({
    scene: str, dryRun: { type: 'boolean' },
    steps: { type: 'array', minItems: 1, items: { oneOf: [
        schema({ op: { const: 'create' }, path: str, name: str, components: { type: 'array', items: str }, prefab: str }, ['op', 'path', 'name']),
        schema({ op: { const: 'add' }, path: str, component: str }, ['op', 'path', 'component']),
        schema({ op: { const: 'set' }, path: str, field: str, value: {} }, ['op', 'path', 'field', 'value']),
    ] } },
}, ['scene', 'steps', 'dryRun']), async args => {
    if (typeof args.dryRun !== 'boolean') throw new Error('请明确指定 dryRun');
    const result = await scene('batch', args);
    if (!args.dryRun) pendingScene = result.scene;
    return result;
}, true);
tool('cocos_save', '仅保存本次 MCP 会话已成功批量修改的场景。请先确认没有他人的修改。', schema({ scene: str }, ['scene']), async args => {
    if (!args.scene || args.scene !== pendingScene) throw new Error('本次会话未对该场景成功执行批量写入，未保存');
    const status = await scene('save', { scene: args.scene });
    if (status.dirty !== false) throw new Error('保存状态未确认，请检查场景');
    pendingScene = null;
    return status;
}, true);

// 精简模式复用原有处理函数，只缩短客户端加载的工具定义。
const lean = process.argv.includes('--lean');
if (lean) {
    const readOps = new Map(['context', 'selection', 'find', 'diff', 'code', 'tree', 'node', 'components', 'refs', 'preview']
        .map(key => [key, handlers.get('cocos_' + key)]));
    for (const key of readOps.keys()) handlers.delete('cocos_' + key);
    tools.length = 0;
    tool('cocos_read', '先 context。find 用 component+fields 查值，track 后 diff 传 since 查变化，more 续页。code 用 component 查 TS 接口，加 field 读成员，mode=search 时传关键词给 component。next 传 offset。', schema({
        op: { type: 'string', enum: [...readOps.keys()] }, ...findProps, mode, since: str, field: str, url: str, depth: page,
    }, ['op']), ({ op, ...args }) => {
        const action = readOps.get(op);
        if (!action) throw new Error('未知查询');
        return action(args);
    });
    tool('cocos_refresh', '重新导入 db://assets 资源。', schema({ url: str }), handlers.get('cocos_refresh'), true);
    tool('cocos_batch', '每步含 path 和 op。create 用 name 和 components，add 用 component，set 用 field 和 value。dryRun 仅预览 set。', schema({
        scene: str, dryRun: { type: 'boolean' }, steps: { type: 'array', items: { type: 'object' } },
    }, ['scene', 'steps', 'dryRun']), handlers.get('cocos_batch'), true);
    tool('cocos_save', '核对无他人改动后保存本会话批量修改的场景。', schema({ scene: str }, ['scene']), handlers.get('cocos_save'), true);
}

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
async function handle(line) {
    let msg;
    try { msg = JSON.parse(line); }
    catch { return send({ id: null, error: { code: -32700, message: 'Invalid JSON' } }); }
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    const { id, method, params } = msg;
    if (id === undefined) return;
    const result = data => send({ id, result: data });
    switch (method) {
        case 'initialize': return result({
            protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
            capabilities: { tools: {} }, serverInfo: { name: 'ai-scene-bridge', version },
            instructions: '请先用 ' + (lean ? 'cocos_read op=context' : 'cocos_context') + ' 核对场景，保留已有未保存修改。优先 find，按需读取字段。',
        });
        case 'ping': return result({});
        case 'tools/list': return result({ tools });
        case 'tools/call': {
            const action = handlers.get(params?.name);
            if (!action) return send({ id, error: { code: -32602, message: 'Unknown tool' } });
            try {
                const args = params.arguments ?? {};
                if (typeof args !== 'object' || Array.isArray(args)) throw new Error('参数需要是对象');
                const value = await action(args);
                return result({ content: [{ type: 'text', text: JSON.stringify(value) }] });
            } catch (error) {
                return result({ isError: true, content: [{ type: 'text', text: error.message }] });
            }
        }
        default: send({ id, error: { code: -32601, message: 'Method not found' } });
    }
}

async function serve() {
    const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) if (line.trim()) await handle(line);
}
if (require.main === module) serve().catch(error => { console.error(error.message); process.exitCode = 1; });
