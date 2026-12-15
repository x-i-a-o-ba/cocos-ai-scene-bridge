'use strict';
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { version, name } = require('./package.json');
const { snippets, createCodexConfig } = require('./Connect.cjs');
const { createUsage } = require('./Usage.cjs');

const reads = new Set(['status', 'doctor', 'context', 'selection', 'find', 'diff', 'tree', 'node', 'components', 'refs', 'preview-url']);
const sceneChanges = new Set(['create', 'remove', 'move', 'add-component', 'remove-component', 'set', 'batch']);
const limit = 1024 * 1024;

function createService(ops, recordWrite) {
    let server, info, modeFile, infoFile, heartbeat;
    let readOnly = false, fault = '', busy = 0;
    let queue = Promise.resolve();
    const usage = createUsage();

    function details() {
        return { version, online: !!server?.listening && !fault, port: info?.port, readOnly, fault, busy };
    }

    function published() {
        try { return JSON.parse(fs.readFileSync(infoFile, 'utf8')); }
        catch { return null; }
    }

    // 只替换本实例的记录。旧实例退出时不能清掉新实例的连接文件。
    function publish(force = false) {
        if (!info || !server?.listening) return;
        try {
            const current = published();
            if (current?.token === info.token && current.port === info.port && current.project === info.project) {
                fault = '';
                return;
            }
            if (!force && current?.token && current.token !== info.token) {
                fault = '发现另一份连接记录，请核对工程后修复连接。';
                return;
            }
            fs.mkdirSync(path.dirname(infoFile), { recursive: true });
            const pending = infoFile + '.' + process.pid + '.tmp';
            fs.writeFileSync(pending, JSON.stringify(info), { mode: 0o600 });
            fs.renameSync(pending, infoFile);
            fault = '';
        } catch (error) { fault = '无法写入连接信息：' + error.message; }
    }

    function listen() {
        const token = crypto.randomBytes(24).toString('hex');
        const instance = http.createServer((req, res) => {
            const reply = (status, body) => {
                if (res.destroyed || res.writableEnded) return;
                const payload = JSON.stringify(body);
                res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(payload);
                return payload;
            };
            const error = (message, status = 400) => reply(status, { ok: false, error: message });
            if (instance !== server || req.method !== 'POST' || req.url !== '/' || req.headers['x-ai-bridge-token'] !== token) {
                return error('拒绝访问', 403);
            }
            let size = 0;
            const chunks = [];
            req.on('data', chunk => {
                size += chunk.length;
                if (size > limit) return error('请求超过 1 MB，请分批提交', 413);
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (size > limit) return;
                let body;
                try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
                catch { return error('请求不是 JSON'); }
                const op = body?.op, args = body?.args ?? {};
                // code 在 CLI/MCP 进程执行，仅接收计数，不传脚本正文。
                if (op === 'code-usage') return usage.code(args) ? reply(200, { ok: true }) : error('无效统计');
                if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(ops, op)) return error('未知操作');
                if (typeof args !== 'object' || Array.isArray(args)) return error('参数需要是对象');
                const write = !reads.has(op) && !(op === 'batch' && args.dryRun === true);
                // 排队时和执行时均检查权限。断开连接不重放修改。
                const blocked = write && readOnly;
                busy++;
                queue = queue.then(async () => {
                    const started = Date.now();
                    let ok = false, output = '';
                    try {
                        if (instance !== server || res.destroyed) throw new Error('场景桥已断开');
                        if (blocked || (readOnly && write)) throw new Error('场景桥处于只读模式，请在工具 → AI 场景桥中允许写入');
                        const result = await ops[op](args);
                        // Creator 3.8.8 对 set-property 不一定主动标脏。每次最外层操作完成后只提交一次编辑器快照。
                        if (write && sceneChanges.has(op)) {
                            await recordWrite();
                            try { await Editor.Message.request('scene', 'snapshot'); }
                            catch (e) { throw new Error('改动已执行，编辑器快照失败，请核对后再保存：' + e.message); }
                        }
                        // 复用已序列化的结果，不计入仅供桥内部使用的响应外壳。
                        const payload = reply(200, { ok: true, result });
                        output = payload?.slice('{"ok":true,"result":'.length, -1) || '';
                        ok = true;
                    } catch (e) {
                        output = e.message || String(e);
                        error(output, 200);
                    }
                    finally {
                        busy--;
                        if (instance === server) usage.record({ op, ok, write, time: started, ms: Date.now() - started },
                            JSON.stringify({ op, args }), output);
                    }
                });
            });
        });
        server = instance;
        instance.on('error', error => {
            if (server === instance) {
                fault = error.message;
                console.error('[AI场景桥] 启动失败', fault);
            }
        });
        instance.listen(0, '127.0.0.1', () => {
            if (server !== instance) return instance.close();
            info = { port: instance.address().port, token, pid: process.pid, project: Editor.Project.path, version, codeUsage: true };
            publish(true);
            console.log('[AI场景桥] 已启动 127.0.0.1:' + info.port);
        });
    }

    function load() {
        if (server) return;
        const project = Editor.Project.path;
        infoFile = path.join(project, 'temp', 'ai-scene-bridge.json');
        modeFile = path.join(project, 'profiles', 'ai-scene-bridge.json');
        try { readOnly = fs.existsSync(modeFile) && JSON.parse(fs.readFileSync(modeFile, 'utf8')).readOnly !== false; }
        catch { readOnly = true; }
        listen();
        heartbeat = setInterval(publish, 10000);
        heartbeat.unref?.();
    }

    function unload() {
        clearInterval(heartbeat);
        if (server) server.close();
        server = null;
        try { if (info && published()?.token === info.token) fs.unlinkSync(infoFile); } catch { /* 已被清理 */ }
        info = null;
        usage.close();
    }

    async function snapshot(full = false) {
        publish();
        const state = { ...details(), project: Editor.Project.path, ...usage.snapshot() };
        try {
            const scene = await ops.status();
            Object.assign(state, scene);
            if (full && scene.scene && !busy) {
                const context = await ops.context();
                state.roots = context.roots;
                if (state.roots.includes('ManagerRoot') && state.roots.includes('UIRoot')) Object.assign(state, context);
            }
        } catch (error) { state.sceneError = error.message; }
        return state;
    }

    const methods = {
        open() { return Editor.Panel.open(name); },
        snapshot,
        control(action) {
            if (action === 'reset-usage') {
                usage.reset();
                return '已清零本次统计和最近操作';
            }
            if (action === 'repair') {
                if (busy) throw new Error('正在执行操作，请稍后重试');
                if (!server?.listening) { unload(); load(); }
                else publish(true);
                if (fault) throw new Error(fault);
                return '已重新检查本机服务和连接文件';
            }
            if (action === 'codex') return createCodexConfig(Editor.Project.path);
            if (!['readonly', 'writable'].includes(action)) throw new Error('未知操作');
            const next = action === 'readonly';
            fs.mkdirSync(path.dirname(modeFile), { recursive: true });
            fs.writeFileSync(modeFile, JSON.stringify({ readOnly: next }));
            readOnly = next;
            return next ? '已限制为只读，正在执行的操作会继续完成' : '已允许本工程的场景桥写入';
        },
        async copy(key) {
            const options = snippets(Editor.Project.path);
            if (key === 'selection') {
                const selected = await ops.selection();
                if (!selected.length) throw new Error('请在层级管理器中选中节点');
                options.selection = selected.map(item => item.path + '  uuid:' + item.uuid).join('\n');
            }
            if (!Object.prototype.hasOwnProperty.call(options, key)) throw new Error('未知复制项');
            require('electron').clipboard.writeText(options[key]);
            return '已复制到剪贴板';
        },
    };
    return { methods, load, unload, details };
}

module.exports = { createService };
