/**
 * client.js — boot-wake 管理界面（纯 DOM，无外部依赖）
 *
 * 提供「自动唤醒」面板：
 *   · 总开关 / 心跳间隔
 *   · 目标列表（增删改）
 *   · 测试唤醒
 *   · 状态查看
 */
window.__ModuleLoader__.load({
  id: 'dsh-boot-wake',
  factory: (require) => {
    const exports = {};

    const CSS = `
      .bw-card{font-family:system-ui,-apple-system,sans-serif;border:1px solid rgba(128,128,128,.25);border-radius:10px;padding:14px;margin:10px 0;background:rgba(128,128,128,.04)}
      .bw-h{display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px;margin-bottom:10px}
      .bw-tag{display:inline-block;padding:1px 7px;border-radius:10px;font-size:11px;background:rgba(128,128,128,.18);margin-left:6px}
      .bw-tag.on{background:rgba(34,197,94,.2);color:#22c55e}
      .bw-tag.off{background:rgba(128,128,128,.2);opacity:.7}
      .bw-row{display:flex;justify-content:space-between;align-items:center;padding:6px 0;font-size:13px;border-bottom:1px solid rgba(128,128,128,.12)}
      .bw-row:last-child{border-bottom:none}
      .bw-k{opacity:.7}
      .bw-v{font-variant-numeric:tabular-nums}
      .bw-btns{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}
      .bw-btn{padding:5px 11px;border:1px solid rgba(128,128,128,.35);border-radius:6px;background:transparent;cursor:pointer;font-size:12px}
      .bw-btn:hover{background:rgba(128,128,128,.12)}
      .bw-btn:disabled{opacity:.5;cursor:not-allowed}
      .bw-btn.primary{background:rgba(59,130,246,.15);border-color:rgba(59,130,246,.4)}
      .bw-btn.danger{border-color:rgba(239,68,68,.4);color:#ef4444}
      .bw-target{border:1px solid rgba(128,128,128,.2);border-radius:8px;padding:10px;margin:8px 0;background:rgba(128,128,128,.03)}
      .bw-target.off{opacity:.55}
      .bw-t-hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
      .bw-t-name{font-weight:600;font-size:13px}
      .bw-t-meta{font-size:11px;opacity:.65;margin:2px 0;word-break:break-all}
      .bw-t-acts{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
      .bw-input{width:100%;padding:6px 8px;border:1px solid rgba(128,128,128,.3);border-radius:6px;background:rgba(0,0,0,.15);color:inherit;font-size:12px;box-sizing:border-box;margin-top:4px}
      .bw-form{border:1px dashed rgba(128,128,128,.4);border-radius:8px;padding:10px;margin-top:10px}
      .bw-err{color:#ef4444;font-size:12px;margin-top:6px}
      .bw-ok{color:#22c55e;font-size:12px;margin-top:6px}
      .bw-hist{border:1px solid rgba(128,128,128,.2);border-radius:8px;padding:10px;margin:8px 0;background:rgba(128,128,128,.03)}
      .bw-h-row{display:flex;gap:8px;align-items:baseline;padding:4px 0;font-size:12px;border-bottom:1px solid rgba(128,128,128,.1)}
      .bw-h-row:last-child{border-bottom:none}
      .bw-h-time{opacity:.65;font-variant-numeric:tabular-nums;flex:0 0 96px}
      .bw-h-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .bw-h-kind{font-size:11px;padding:0 6px;border-radius:8px;background:rgba(128,128,128,.18)}
      .bw-h-ok{color:#22c55e;flex:0 0 auto}
      .bw-h-fail{color:#ef4444;flex:0 0 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px}
      .bw-empty{opacity:.55;font-size:12px;padding:4px 0}
    `;
    const h = (tag, props = {}, ...kids) => {
      const el = document.createElement(tag);
      for (const [k, v] of Object.entries(props)) {
        if (k === 'style') el.style.cssText = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v != null) el.setAttribute(k, v);
      }
      for (const kid of kids.flat()) {
        if (kid == null) continue;
        el.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
      }
      return el;
    };

    const api = async (method = 'GET', body = null) => {
      const opt = { method, headers: { 'Content-Type': 'application/json' } };
      if (body) opt.body = JSON.stringify(body);
      const r = await fetch('/api/boot-wake', opt);
      return r.json();
    };

    const fmtAgo = (iso) => {
      if (!iso) return '从未';
      const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
      if (s < 60) return `${s}秒前`;
      if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
      if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
      return `${Math.floor(s / 86400)}天前`;
    };

    async function render(host) {
      host.textContent = '';
      const style = h('style'); style.textContent = CSS; host.append(style);
      const card = h('div', { class: 'bw-card' });
      host.append(card);

      let d;
      try { d = await api(); }
      catch (e) { card.append(h('div', { class: 'bw-err' }, '无法连接插件：' + e.message)); return; }

      const st = d.status ?? {}, cfg = d.config ?? {}, state = d.state ?? {};
      const targets = cfg.targets ?? [];

      card.append(h('div', { class: 'bw-h' },
        '🔔 自动唤醒',
        h('span', { class: 'bw-tag ' + (cfg.enabled ? 'on' : 'off') }, cfg.enabled ? '已启用' : '已停用')));

      const row = (k, v) => h('div', { class: 'bw-row' },
        h('span', { class: 'bw-k' }, k), h('span', { class: 'bw-v' }, String(v)));

      card.append(row('检查间隔', ((cfg.heartbeatMs ?? 60000) / 1000) + ' 秒'));
      card.append(row('目标数量', targets.length + ' 个'));
      card.append(row('上次唤醒', fmtAgo(st.lastWakeAt) + (st.lastWakeTarget ? ` · ${st.lastWakeTarget}` : '')));
      card.append(row('累计唤醒', (st.wakeCount ?? 0) + ' 次'));
      card.append(row('本次启动', st.bootDetected ? '检测到重启' : '非重启'));
      if (st.lastError) card.append(row('最近错误', st.lastError));

      // 目标列表
      for (const t of targets) {
        const marks = state.marks?.[t.id] ?? {};
        const box = h('div', { class: 'bw-target' + (t.enabled ? '' : ' off') });
        box.append(h('div', { class: 'bw-t-hd' },
          h('span', { class: 'bw-t-name' }, (t.enabled ? '● ' : '○ ') + (t.name || t.id)),
          h('span', { class: 'bw-tag' }, t.enabled ? '启用' : '停用')));
        box.append(h('div', { class: 'bw-t-meta' }, '会话: ' + t.sessionId));
        if (t.rebootMessage) box.append(h('div', { class: 'bw-t-meta' }, '重启: ' + t.rebootMessage.slice(0, 40) + (t.rebootMessage.length > 40 ? '…' : '')));
        if (t.dailyMessage) box.append(h('div', { class: 'bw-t-meta' }, '签到: ' + t.dailyMessage.slice(0, 40) + (t.dailyMessage.length > 40 ? '…' : '')));
        if (marks.dailyDay) box.append(h('div', { class: 'bw-t-meta' }, '签到记录: ' + marks.dailyDay));

        const acts = h('div', { class: 'bw-t-acts' });
        // [UX改进 2026-09-19] 按钮执行后显示结果反馈（成功/失败都在按钮上体现）
        const mkBtn = (label, fn, cls = '') => h('button', {
          class: 'bw-btn ' + cls,
          onclick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true; const orig = btn.textContent; btn.textContent = '…';
            try {
              const r = await fn();
              // 检查返回结果（API 返回 {ok:bool} 或 {ok,error}）
              if (r && typeof r === 'object' && 'ok' in r) {
                btn.textContent = r.ok ? '✅ ' + orig : '❌ ' + orig;
                if (!r.ok && r.error) alert('操作失败：' + r.error);
              } else {
                btn.textContent = '✅ ' + orig;
              }
            } catch (err) {
              btn.textContent = '❌ ' + orig;
              alert('失败: ' + err.message);
            }
            // 1.2 秒后恢复原文案并刷新
            setTimeout(() => {
              btn.textContent = orig;
              btn.disabled = false;
              void render(host);
            }, 1200);
          },
        }, label);
        acts.append(mkBtn('测试重启消息', () => api('POST', { action: 'test', id: t.id, kind: 'reboot' })));
        if (t.dailyMessage) acts.append(mkBtn('测试签到消息', () => api('POST', { action: 'test', id: t.id, kind: 'daily' })));
        acts.append(mkBtn(t.enabled ? '停用' : '启用', () =>
          api('POST', { action: 'update', target: { id: t.id, enabled: !t.enabled } })));
        acts.append(mkBtn('删除', () => {
          // [UX改进] 明确告知后果，避免误删
          if (!confirm(`确认删除「${t.name || t.id}」？\n\n删除后该会话将不再自动唤醒（此操作不可撤销）`)) {
            return Promise.resolve({ ok: true });   // 用户取消 → 不显示失败
          }
          return api('POST', { action: 'delete', id: t.id });
        }, 'danger'));
        box.append(acts);
        card.append(box);
      }

      // 添加表单
      const form = h('div', { class: 'bw-form' });
      form.append(h('div', { class: 'bw-k', style: 'margin-bottom:6px' }, '添加唤醒目标'));
      const iName = h('input', { class: 'bw-input', placeholder: '名称（如：财富自由）' });
      const iSid = h('input', { class: 'bw-input', placeholder: '会话ID（session-...）' });
      const iReboot = h('input', { class: 'bw-input', placeholder: '重启唤醒消息' });
      const iDaily = h('input', { class: 'bw-input', placeholder: '每日签到消息（留空=不签到）' });
      form.append(iName, iSid, iReboot, iDaily);
      let msg = null;
      const submit = h('button', {
        class: 'bw-btn primary', style: 'margin-top:8px',
        onclick: async (e) => {
          const btn = e.currentTarget; btn.disabled = true;
          try {
            const r = await api('POST', {
              action: 'add',
              target: {
                name: iName.value.trim() || iSid.value.trim().slice(0, 16),
                sessionId: iSid.value.trim(),
                rebootMessage: iReboot.value.trim() || undefined,
                dailyMessage: iDaily.value.trim() || undefined,
              },
            });
            if (!r.ok) { if (msg) msg.textContent = '错误: ' + r.error; else { msg = h('div', { class: 'bw-err' }); form.append(msg); msg.textContent = '错误: ' + r.error; } btn.disabled = false; return; }
            await render(host);
          } catch (err) { alert(err.message); btn.disabled = false; }
        },
      }, '添加');
      form.append(submit);
      card.append(form);

      // 全局按钮
      const btns = h('div', { class: 'bw-btns' });
      const mk = (label, fn, cls = '') => h('button', {
        class: 'bw-btn ' + cls,
        onclick: async (e) => {
          const btn = e.currentTarget; btn.disabled = true;
          try { await fn(); } catch (err) { alert(err.message); }
          btn.disabled = false;
          await render(host);
        },
      }, label);
      btns.append(mk(cfg.enabled ? '停用全部' : '启用全部', () => api('POST', { action: 'toggle' })));
      btns.append(mk('刷新', () => Promise.resolve()));
      card.append(btns);

      card.append(h('div', { class: 'bw-k', style: 'margin-top:8px;font-size:11px' },
        `进程 PID: ${state.pid ?? '?'} · 最后检查: ${fmtAgo(st.lastTick)}`));
    }

    // [修复] 通过 require 获取 DSH 提供的 React
    let React = null;
    try { React = require('react'); } catch { React = null; }

    /** 面板组件（DSH 以 React 组件形式挂载）*/
    function BootWakeSection() {
      const ref = React?.useRef?.(null);
      React?.useEffect?.(() => {
        const el = ref?.current;
        if (el && !el.__bwMounted) {
          el.__bwMounted = true;
          void render(el);
        }
      }, []);
      if (!React) return null;
      return React.createElement('div', { ref, className: 'bw-root', style: { padding: '4px 0' } });
    }

    exports.apply = (ctx) => {
      try {
        // DSH 标准：通过 slots.inject('settings.section') 注册设置面板
        if (ctx?.slots?.inject && ctx?.slots?.register) {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'boot-wake',
            order: 80,
            label: () => '自动唤醒',
            inject: () => ({}),
          }, BootWakeSection));
          return;
        }
        // 兼容旧写法
        const anchor = ctx?.settings?.register?.bind(ctx.settings);
        if (anchor) {
          ctx.effect?.(() => anchor({
            id: 'boot-wake-panel',
            title: '自动唤醒',
            order: 80,
            render: async (host) => { await render(host); },
          }));
        }
      } catch (e) { console.warn('[boot-wake] 客户端注册失败', e); }
    };

    exports.inject = ['slots'];   // [修复] 声明 slots 依赖，否则 ctx.slots 不可访问
    return exports;
  },
});
