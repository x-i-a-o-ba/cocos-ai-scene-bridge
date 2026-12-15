'use strict';
const fs = require('fs');
const path = require('path');

const entry = 'extensions/ai-scene-bridge/Mcp.cjs';
const command = 'node extensions/ai-scene-bridge/Scene.cjs';
const toml = file => '[mcp_servers.cocos_scene]\ncommand = "node"\nargs = [' + JSON.stringify(file) + ', "--lean"]\n';

function snippets(project) {
    const file = path.join(project, entry).replace(/\\/g, '/');
    return {
        command: command + ' context',
        prompt: [
            '请在当前 Cocos Creator 工程根目录工作，遵守项目的 AGENTS.md（如有）。',
            '先执行 ' + command + ' context，核对工程、场景和未保存状态。',
            '只走场景桥，不直接写 .scene。按需 find --component 类名 --fields 字段1,字段2 或 find --selected。反复查同一范围时加 --track，后续 diff <since>。',
            '读 TS 先用 code 类名 查接口，按需加 --member 方法名 或 --deps。找声明用 code --search 关键词。',
            '已有未保存修改时先保留，不切场景，不擅自保存。仅执行我随后指定的任务。',
        ].join('\n'),
        json: JSON.stringify({ mcpServers: { cocos_scene: { command: 'node', args: [file, '--lean'] } } }, null, 2),
        toml: toml(file),
    };
}

// 只通过面板明确点击创建。不写全局配置，不向已有 TOML 盲目追加内容。
function createCodexConfig(project) {
    const dir = path.join(project, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('配置目录是链接，请手动合并 TOML。');
    const file = path.join(dir, 'config.toml');
    try {
        fs.writeFileSync(file, toml(entry), { flag: 'wx' });
    } catch (error) {
        if (error.code === 'EEXIST') throw new Error('已有 .codex/config.toml，未覆盖。可复制 TOML 手动合并。');
        throw error;
    }
    return '已创建 .codex/config.toml。请从工程根目录重新打开受信任的项目。';
}

module.exports = { snippets, createCodexConfig };
