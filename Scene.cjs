// 命令行调用 AI 场景桥（extensions/ai-scene-bridge），在已打开的 Creator 里查询和修改当前场景。
// 用法：npm run scene -- <命令> [参数]，不带命令时打印帮助。值能按 JSON 解析就按 JSON，否则当字符串。
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const root = path.resolve(__dirname, '../..');
const infoFile = path.join(root, 'temp', 'ai-scene-bridge.json');

const HELP = `AI 场景桥（Creator 打开本工程并启用扩展后，在工程根目录运行 node extensions/ai-scene-bridge/Scene.cjs <命令>）

查询
  doctor                              自检服务、版本、写入模式及当前场景
  code <类名或 assets/...ts>           本地查 TS 公开接口和行号，可加 --all 含非公开成员
    --member 方法名 | --deps           只读指定成员源码，或查文件的直接导入和使用者
  code --search 关键词                 按类型、ccclass 或成员名搜索，--offset 接 next，列表可加 --limit 1~50
  selection                           当前选中的节点路径、UUID 和组件
  find [关键词]                        搜索节点或组件，默认 10 条，--limit 1~50，--offset 从 next 续查
    --component 类名                   精确过滤组件，--fields 可省略组件名
    --under 父路径 | --selected | --path 节点路径   指定范围，三选一
    --fields 字段1,字段2               数组返回长度，[0] 取单行
  例：find --component PlayerRockerMove --fields moveSpeed,rotateSpeed
  例：find --selected --fields position,scale
    --track                           跟踪全部命中项，返回 since。默认跟踪路径、组件和启用状态，指定 fields 则只跟踪路径和所选字段
  diff <since>                        只读变化，未变复用原编号，有 more 时传 more 续页，下一轮用新 since
  非交互输出默认紧凑 JSON，末尾加 --pretty 可缩进显示，--compact 强制单行。
  mcp-config                          输出本工程的 MCP 客户端配置（无需启动 Creator）
  context                             读取当前工程、场景、未保存状态、入口组件和失败开关
  refs <db://assets/...>              只读查询资源的序列化引用、静态导入和字面量加载路径
  status                              当前场景、是否有未保存改动
  tree [节点路径] [--depth 3]          节点树（名字、组件、子节点）
  node <节点路径>                      节点属性和各组件参数（字段名 → 当前值，labels 为中文名）
  node <节点路径> --field 组件.属性      只读该字段；数组另给出新增条目的默认值 itemDefault
  components [关键字]                  已编译、可添加的组件类
  preview-url                          浏览器预览地址

修改（编辑器内可撤销；完成后用 save 保存）
  create <父路径> <名字> [组件...] [--prefab db://...]
  remove <节点路径>
  move <节点路径> <新父路径>
  add <节点路径> <组件类型>
  remove-comp <节点路径> <组件类型>
  set <节点路径> <属性> <值>            节点属性：name active position rotation scale layer
  set <节点路径> <组件类型>.<属性> <值>  组件参数
  set-json <节点路径> <属性>           从标准输入读取 JSON，适合 PowerShell 管道和多行配置
  batch                               管道传入 {"scene":"db://assets/Scene/Run.scene","steps":[{"op":"set","path":"WorldRoot","field":"active","value":true}]}
                                      create 用 path 指定父节点并传 name、components，add 传 path、component。先建结构再设值，手动 save。
                                      对已有字段传 "dryRun":true 可预览差异。写入要求当前场景已保存。
  save                                 保存当前场景
  open <db://assets/...scene>          打开场景（当前场景有未保存改动时拒绝）
  copy-asset <db://源> <db://目标>     复制资源，例如复制模板场景
  move-asset <db://源> <db://目标>     改名 / 移动资源（UUID 不变，引用不断）
  delete-asset <db://资源或目录>       删除资源；仍被其他资源引用、或是当前场景时拒绝
  refresh [db://assets/...]            让 Creator 重新导入资源、编译新脚本

值的写法
  数字/布尔：5、true      向量：[0,1,0]      颜色：#ff8800
  引用：节点路径、节点路径#组件类型、db://资源地址、uuid:xxx、null
  数组：JSON 数组，如 '["WorldRoot/出生点1","WorldRoot/出生点2"]'
  配置数组可写为 '[{"key":"click","volume":0.7}]'。长度取输入长度，已有条目按索引保留未填字段，新增条目取默认值。
  节点路径从场景根下第一层开始，如 WorldRoot/角色层/玩家；同名节点用 uuid:xxx 指定。`;

function parseValue(text) {
    if (text === undefined) return undefined;
    try { return JSON.parse(text); } catch { return text; }
}

function parseArgs(argv) {
    const positional = [], flags = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
        else positional.push(argv[i]);
    }
    return { positional, flags };
}

function readCode(positional, flags) {
    const { search, member, deps, all, offset, limit } = flags;
    const allowed = ['search', 'member', 'deps', 'all', 'offset', 'limit', 'pretty', 'compact'];
    if (Object.keys(flags).some(key => !allowed.includes(key)) ||
        positional.length !== (search === undefined ? 1 : 0) ||
        [search, member, deps, all].filter(arg => arg !== undefined).length > 1 ||
        [search, member, offset, limit].includes(true) || [deps, all].some(arg => arg !== undefined && arg !== true)) {
        throw new Error('用法：code <类名或路径> [--all | --member 名称 | --deps] 或 code --search 关键词');
    }
    return code({
        component: search ?? positional[0], field: member,
        mode: search !== undefined ? 'search' : deps ? 'deps' : all ? 'all' : 'api',
        offset: offset === undefined ? undefined : Number(offset), limit: limit === undefined ? undefined : Number(limit),
    });
}

function readInput(command) {
    if (process.stdin.isTTY) throw new Error(command + ' 需要通过管道传入 JSON');
    try { return JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) { throw new Error(command + ' 需要有效 JSON：' + error.message); }
}

function buildRequest(command, p, flags) {
    switch (command) {
        case 'doctor': case 'selection': case 'context': case 'status': case 'save': case 'preview-url': return { op: command, args: {} };
        case 'diff':
            if (p.length !== 1) throw new Error('用法：diff <find --track 返回的 since 或 more>');
            return { op: 'diff', args: { since: p[0] } };
        case 'find': {
            const { fields, selected, component, path, under, limit, offset, track } = flags;
            if (track !== undefined && track !== true) throw new Error('请将 --track 放在关键词后');
            if (p.length > 1 || [fields, component, path, under, limit, offset].includes(true) ||
                (selected !== undefined && selected !== true)) throw new Error('find 参数错误，请查看 help');
            for (const key of Object.keys(flags)) {
                if (!['fields', 'selected', 'component', 'path', 'under', 'limit', 'offset', 'track', 'pretty', 'compact'].includes(key)) {
                    throw new Error('find 未知选项 --' + key);
                }
            }
            return { op: 'find', args: {
                keyword: p[0], path, under, component, selected, track, fields: fields?.split(',').map(s => s.trim()),
                limit: limit === undefined ? undefined : Number(limit), offset: offset === undefined ? undefined : Number(offset),
            } };
        }
        case 'refs': return { op: command, args: { url: p[0] } };
        case 'batch': return { op: command, args: readInput(command) };
        case 'tree': return { op: 'tree', args: { path: p[0] || '', depth: flags.depth !== undefined ? Number(flags.depth) : 3 } };
        case 'node': return { op: 'node', args: { path: p[0], field: flags.field } };
        case 'components': return { op: 'components', args: { keyword: p[0] || '' } };
        case 'create': return { op: 'create', args: { parent: p[0], name: p[1], components: p.slice(2), prefab: flags.prefab } };
        case 'remove': return { op: 'remove', args: { path: p[0] } };
        case 'move': return { op: 'move', args: { path: p[0], parent: p[1] } };
        case 'add': return { op: 'add-component', args: { path: p[0], component: p[1] } };
        case 'remove-comp': return { op: 'remove-component', args: { path: p[0], component: p[1] } };
        case 'set':
        case 'set-json': {
            const fromStdin = command === 'set-json';
            if (fromStdin && p.length !== 2) throw new Error('用法：通过管道传入 JSON，set-json <节点路径> <属性 或 组件类型.属性>');
            if (!fromStdin && p.length !== 3) throw new Error('用法：set <节点路径> <属性 或 组件类型.属性> <值>');
            const key = p[1];
            const dot = key.lastIndexOf('.');
            const target = dot > 0 ? key.slice(0, dot) : 'node';
            const prop = dot > 0 ? key.slice(dot + 1) : key;
            const value = fromStdin ? readInput(command) : parseValue(p[2]);
            return { op: 'set', args: { path: p[0], target, prop, value } };
        }
        case 'open': return { op: 'open', args: { scene: p[0] } };
        case 'copy-asset': case 'move-asset': return { op: command, args: { from: p[0], to: p[1] } };
        case 'delete-asset': return { op: 'delete-asset', args: { url: p[0] } };
        case 'refresh': return { op: 'refresh', args: p[0] ? { url: p[0] } : {} };
        default: throw new Error(`未知命令 ${command}\n\n${HELP}`);
    }
}

function send(info, body, timeout = 60000) {
    return new Promise((resolve, reject) => {
        const data = Buffer.from(JSON.stringify(body), 'utf8');
        const req = http.request({ host: '127.0.0.1', port: info.port, method: 'POST', path: '/',
            headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'x-ai-bridge-token': info.token } }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
        });
        req.on('error', reject);
        req.setTimeout(timeout, () => req.destroy(new Error('场景桥请求超时')));
        req.end(data);
    });
}

function connection() {
    if (!fs.existsSync(infoFile)) {
        throw new Error('找不到 temp/ai-scene-bridge.json：请用 Creator 3.8.8 打开本工程，并在“扩展管理器”中启用 ai-scene-bridge。');
    }
    let info;
    try { info = JSON.parse(fs.readFileSync(infoFile, 'utf8')); }
    catch { throw new Error('连接文件无效。请打开「工具 → AI 场景桥」并点击修复连接。'); }
    if (!Number.isInteger(info?.port) || !info.token || !info.project) throw new Error('场景桥连接信息不完整，请在插件窗口修复连接');
    if (path.resolve(info.project || '') !== root) throw new Error(`场景桥属于另一个工程：${info.project}`);
    return info;
}

// 本地查询在离线时也可用。仅向本工程在线的新版面板上报数字，失败不影响查询。
async function code(args) {
    const start = Date.now();
    let result, failure;
    try {
        result = require('./Code.cjs').code(args);
        return result;
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        try {
            const info = connection();
            if (info.codeUsage === true) {
                const ms = Date.now() - start;
                const tokens = require('./TokenCounter.cjs').measure(JSON.stringify({ op: 'code', args }),
                    failure ? failure.message : JSON.stringify(result));
                await send(info, { op: 'code-usage', args: { ok: !failure, ms, tokens } }, 300);
            }
        } catch { /* 可离线查询 */ }
    }
}

async function scene(op, args = {}) {
    const info = connection();
    let response;
    try { response = await send(info, { op, args }); }
    catch (error) {
        if (error.code === 'ECONNREFUSED') throw new Error('连接已失效。请打开本工程的 Creator，在「工具 → AI 场景桥」修复连接，或在扩展管理器启用插件。');
        throw new Error('场景桥连接中断，请先核对当前场景再重试。' + error.message);
    }
    if (!response.ok) throw new Error(response.error);
    return response.result;
}

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    if (!command || command === 'help' || command === '--help') { console.log(HELP); return; }
    if (command === 'mcp-config') return console.log(require('./Connect.cjs').snippets(root).json);
    const { positional, flags } = parseArgs(rest);
    const pretty = flags.pretty || (process.stdout.isTTY && !flags.compact);
    if (command === 'code') return console.log(JSON.stringify(await readCode(positional, flags), null, pretty ? 2 : 0));
    const body = buildRequest(command, positional, flags);
    console.log(JSON.stringify(await scene(body.op, body.args), null, pretty ? 2 : 0));
}

module.exports = { scene, code, main };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
