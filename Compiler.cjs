const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');

function loadTypeScript() {
    try { return require('typescript'); } catch { /* 优先本地依赖，缺省使用 Creator 自带编译器。 */ }
    const starts = [];
    if (process.env.COCOS_CREATOR_PATH) starts.push(process.env.COCOS_CREATOR_PATH);
    const declarations = path.join(root, 'temp/declarations/cc.d.ts');
    if (fs.existsSync(declarations)) {
        const match = fs.readFileSync(declarations, 'utf8').match(/reference path="([^"]+)"/);
        if (match) starts.push(path.dirname(match[1]));
    }
    for (const start of starts) {
        for (let current = path.resolve(start); ; current = path.dirname(current)) {
            for (const candidate of [
                path.join(current, 'node_modules/typescript'),
                path.join(current, 'resources/app.asar.unpacked/node_modules/typescript'),
            ]) {
                if (fs.existsSync(path.join(candidate, 'package.json'))) return require(candidate);
            }
            if (path.dirname(current) === current) break;
        }
    }
    throw new Error('找不到 TypeScript。请先用 Cocos Creator 3.8.8 打开项目生成 temp，或设置 COCOS_CREATOR_PATH 为编辑器安装目录。');
}

module.exports = { root, loadTypeScript };
