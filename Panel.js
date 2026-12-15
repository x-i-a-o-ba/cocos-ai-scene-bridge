'use strict';

const fs = require('fs');
const path = require('path');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const request = (...args) => Editor.Message.request('ai-scene-bridge', ...args);

function mount(root) {
    const get = id => root.querySelector('#' + id);
    const set = (id, text) => { get(id).textContent = text; };
    let disposed = false, loading = false, scene, mode, ticks = 0, timer, notice;
    function message(text, error = false) {
        clearTimeout(notice);
        set('notice', text);
        get('notice').classList.toggle('error', error);
        notice = setTimeout(() => set('notice', ''), error ? 8500 : 4000);
    }
    const number = value => value.toLocaleString('en-US');
    let lastLog;
    function log(entries, usage, busy) {
        set('activity', busy ? '执行中 ' + busy : usage ? '本次会话 · ' + usage.calls + ' 次' : '本次会话');
        const key = JSON.stringify([entries, usage]);
        if (lastLog === key) return;
        lastLog = key;
        set('totalTokens', usage ? number(usage.request + usage.response) : '—');
        set('requestTokens', usage ? number(usage.request) : '—');
        set('responseTokens', usage ? number(usage.response) : '—');
        set('usageNote', !usage ? '请重载扩展以启用 Token 统计' :
            [usage.pending && usage.pending + ' 次统计中', usage.missing && usage.missing + ' 次未计入'].filter(Boolean).join(' · '));
        const list = get('history');
        list.replaceChildren();
        if (!entries.length) {
            list.textContent = '等待首次调用。用 AI 或命令行读取场景后，记录会出现在这里。';
            return;
        }
        function append(values, className, title = '') {
            const row = document.createElement('div');
            row.className = 'entry ' + className;
            row.title = title;
            for (const text of values) {
                const field = document.createElement('span');
                field.textContent = text;
                row.appendChild(field);
            }
            list.appendChild(row);
        }
        append(['时间', '操作', '耗时', '请求', '返回', '合计'], 'columns');
        for (const item of entries) {
            const time = new Date(item.time).toTimeString().slice(0, 8);
            const t = item.tokens;
            const empty = t === undefined && usage ? '…' : '—';
            const counts = t ? [t.request, t.response, t.request + t.response].map(number) : Array(3).fill(empty);
            const label = item.op + ' · ' + (item.write ? '写入' : '查询');
            append([time, label, item.ok ? item.ms + ' ms' : '失败', ...counts], item.ok ? '' : 'error',
                label + ' · ' + item.ms + ' ms' + (t ? ' · 请求 ' + counts[0] + ' + 返回 ' + counts[1] + ' = ' + counts[2] + ' tokens' : ''));
        }
    }
    async function update(full = false) {
        if (loading || disposed) return;
        loading = true;
        try {
            const s = await request('snapshot', full || ticks++ % 8 === 0);
            if (disposed) return;
            set('status', s.online ? '本机在线' : '未连接');
            get('status').classList.toggle('live', s.online);
            set('version', 'v' + s.version);
            set('host', s.online ? '127.0.0.1  ·  ' + s.port : '服务未就绪');
            set('project', s.project);
            get('project').title = s.project;
            const changed = scene !== s.scene;
            scene = s.scene;
            set('scene', scene ? scene.split('/').pop() : '暂无打开的场景');
            get('scene').title = scene || '';
            set('dirty', s.dirty == null ? '状态未知' : s.dirty ? '未保存' : '已保存');
            get('dirty').classList.toggle('warn', s.dirty !== false);
            if (changed || s.roots) {
                if (changed && !s.roots) ticks = 0;
                set('roots', s.roots?.join('  ·  ') || '—');
                set('entry', s.gameComponents?.join('、') || '—');
                set('failure', typeof s.enableFailure !== 'boolean' ? '—' : s.enableFailure ? '开' : '关');
                get('playable').hidden = !s.gameComponents;
            }
            set('warning', s.fault || s.sceneError || '');
            mode = s.readOnly;
            set('mode', mode ? '只读' : '可读写');
            set('toggle', mode ? '允许写入' : '切为只读');
            get('toggle').disabled = false;
            log(s.history, s.usage, s.busy);
        } catch (error) {
            if (disposed) return;
            set('warning', error.message || String(error));
            set('status', '连接异常');
            get('status').classList.remove('live');
            get('toggle').disabled = true;
        } finally { loading = false; }
    }
    async function click(event) {
        const button = event.target.closest('button');
        if (!button || button.disabled) return;
        const { action, copy } = button.dataset;
        button.disabled = true;
        try {
            if (action === 'refresh') return await update(true);
            const result = copy ? await request('copy', copy)
                : await request('control', action === 'toggle' ? (mode ? 'writable' : 'readonly') : action);
            if (!disposed) message(result);
            await update(true);
        } catch (error) {
            if (!disposed) message(error.message || String(error), true);
        } finally { button.disabled = false; }
    }
    root.addEventListener('click', click);
    update(true);
    timer = setInterval(() => { if (!document.hidden) update(); }, 2000);
    return () => {
        disposed = true;
        clearInterval(timer);
        clearTimeout(notice);
        root.removeEventListener('click', click);
    };
}

module.exports = Editor.Panel.define({
    template: read('Panel.html'),
    style: read('Panel.css'),
    $: { app: '#app' },
    ready() { this.disposeBridge?.(); this.disposeBridge = mount(this.$.app); },
    close() { this.disposeBridge?.(); },
});
