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
      /* ---- v0.4.0 免打扰 ---- */
      .bw-quiet{margin-top:8px;padding:8px;border:1px solid rgba(128,128,128,.22);border-radius:7px;background:rgba(128,128,128,.05)}
      .bw-quiet.active{border-color:rgba(99,102,241,.55);background:rgba(99,102,241,.10)}
      .bw-q-hd{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;margin-bottom:6px}
      .bw-q-row{display:flex;align-items:center;gap:6px;font-size:12px;margin:4px 0;flex-wrap:wrap}
      .bw-q-row label{display:flex;align-items:center;gap:4px;cursor:pointer}
      .bw-q-time{width:auto;min-width:96px;padding:3px 6px;border:1px solid rgba(128,128,128,.35);border-radius:5px;background:rgba(0,0,0,.15);color:inherit;font-size:12px;font-family:inherit}
      .bw-q-hint{font-size:11px;opacity:.6;margin-top:4px;line-height:1.5}
      .bw-banner{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;font-size:12px;
        background:rgba(99,102,241,.14);border:1px solid rgba(99,102,241,.35);margin:8px 0}
      .bw-banner .bw-b-ico{font-size:15px}
      .bw-banner .bw-b-txt{flex:1;line-height:1.5}
      .bw-banner .bw-b-at{font-variant-numeric:tabular-nums;font-weight:600}
      .bw-pend{font-size:11px;opacity:.75;margin-top:2px}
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

    /**
     * [v0.4.0] ISO 时间 → 本地 "HH:mm"。
     * ★ 必须用 Date 的本地 getter：服务端给的是带偏移的 ISO 串
     *   （如 2026-09-20T08:00:00+08:00），浏览器会正确解析成当地时刻。
     *   这里不能对字符串做 slice —— 那是 UTC 切法，会显示错时间。
     */
    const fmtClock = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };

    /** [v0.4.0] 今天是/明天/后天 …… 用于"下次唤醒"的日期提示 */
    const fmtDayHint = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const a = new Date(); a.setHours(0, 0, 0, 0);
      const b = new Date(d); b.setHours(0, 0, 0, 0);
      const diff = Math.round((b - a) / 86400000);
      if (diff === 0) return '今天';
      if (diff === 1) return '明天';
      if (diff === 2) return '后天';
      return `${d.getMonth() + 1}月${d.getDate()}日`;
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

      // [v0.4.0] 下次唤醒预告 —— 静默期让用户心里有底
      const nw = d.nextWake ?? {};
      const pendingCount = (state.deferredList ?? []).length;
      if (pendingCount > 0 || nw.quietUntil) {
        const ico = pendingCount > 0 ? '⏳' : '🌙';
        const txt = pendingCount > 0
          ? `免打扰静默中，已有 ${pendingCount} 条唤醒攒着，将在静默期结束后补发`
          : '当前处于免打扰静默期，这段时间不会唤醒';
        const atTxt = nw.at
          ? ` · ${fmtDayHint(nw.at)} ${fmtClock(nw.at)}`
          : '';
        const banner = h('div', { class: 'bw-banner' },
          h('span', { class: 'bw-b-ico' }, ico),
          h('span', { class: 'bw-b-txt' },
            txt,
            atTxt ? h('span', { class: 'bw-b-at' }, atTxt) : null,
            h('div', { class: 'bw-pend' }, `下次唤醒：${nw.reason ?? '—'}`)));
        // 有攒着的消息时，给一个"现在就发"的出口
        if (pendingCount > 0) {
          banner.append(h('button', {
            class: 'bw-btn',
            onclick: async (e) => {
              const b = e.currentTarget;
              if (!confirm(`立即补发这 ${pendingCount} 条攒下的唤醒？\n\n（正常情况下它们会在静默期结束后自动发出）`)) return;
              b.disabled = true; b.textContent = '…';
              try {
                const r = await api('POST', { action: 'flush-deferred' });
                if (!r.ok) alert('补发失败：' + (r.error ?? '未知错误'));
              } catch (err) { alert('补发失败：' + err.message); }
              await render(host);
            },
          }, '立即补发'));
        }
        card.append(banner);
      }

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

        // ---- [v0.4.0] 免打扰设置 ----
        const q = t.quiet ?? { enabled: false, from: '23:00', to: '08:00', mode: 'defer' };
        const qBox = h('div', { class: 'bw-quiet' + (q.enabled ? ' active' : '') });
        qBox.append(h('div', { class: 'bw-q-hd' }, q.enabled ? '🌙 免打扰' : '🌙 免打扰（已关闭）',
          h('span', { class: 'bw-tag ' + (q.enabled ? 'on' : 'off') }, q.enabled ? '启用' : '停用')));

        // 启用开关（带复选框的 label，点文字也能切换）
        const cbEnable = h('input', { type: 'checkbox' });
        cbEnable.checked = q.enabled === true;
        qBox.append(h('div', { class: 'bw-q-row' },
          h('label', {}, cbEnable, '启用免打扰')));

        // 时间范围 —— 用 <input type="time">，不是文本框
        const iFrom = h('input', { class: 'bw-q-time', type: 'time' });
        const iTo = h('input', { class: 'bw-q-time', type: 'time' });
        iFrom.value = q.from ?? '23:00';
        iTo.value = q.to ?? '08:00';
        qBox.append(h('div', { class: 'bw-q-row' },
          '从', iFrom, '到', iTo));

        // 模式单选
        const mkRadio = (val, label) => {
          const r = h('input', { type: 'radio', name: 'bw-q-' + t.id });
          r.value = val;
          r.checked = (q.mode ?? 'defer') === val;
          return h('label', {}, r, label);
        };
        qBox.append(h('div', { class: 'bw-q-row' },
          '静默期间：', mkRadio('defer', '延后到结束后'), mkRadio('skip', '直接跳过')));

        qBox.append(h('div', { class: 'bw-q-hint' },
          '延后：静默期结束后补发（消息带 ⏳ 标记）· 跳过：当天不再发'));

        const saveQ = h('button', {
          class: 'bw-btn primary', style: 'margin-top:6px',
          onclick: async (e) => {
            const btn = e.currentTarget;
            const radios = qBox.querySelectorAll('input[type=radio]');
            let mode = 'defer';
            for (const r of radios) if (r.checked) mode = r.value;
            const payload = {
              enabled: cbEnable.checked,
              from: iFrom.value || '23:00',
              to: iTo.value || '08:00',
              mode,
            };
            btn.disabled = true; const orig = btn.textContent; btn.textContent = '…';
            try {
              const r = await api('POST', { action: 'update', target: { id: t.id, quiet: payload } });
              if (r.ok) {
                btn.textContent = '✅ 已保存';
                if (r.flushed) btn.textContent = `✅ 已补发 ${r.flushed} 条`;
              } else {
                btn.textContent = '❌ 保存失败';
                alert('保存失败：' + (r.error ?? '未知错误'));
              }
            } catch (err) {
              btn.textContent = '❌ 保存失败';
              alert('保存失败：' + err.message);
            }
            setTimeout(() => { btn.textContent = orig; btn.disabled = false; void render(host); }, 1200);
          },
        }, '保存免打扰');

        const resetQ = h('button', {
          class: 'bw-btn', style: 'margin-top:6px',
          onclick: async () => {
            await api('POST', {
              action: 'update',
              target: { id: t.id, quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } },
            });
            await render(host);
          },
        }, '恢复 23:00→08:00');

        qBox.append(h('div', { class: 'bw-t-acts' }, saveQ, resetQ));
        box.append(qBox);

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

      // [v0.4.0] 新目标默认开启免打扰（23:00→08:00，延后补发）。
      // 默认勾选 = 保护用户：不用他先想到要配，凌晨重启也不会被吵醒。
      const cbNewQuiet = h('input', { type: 'checkbox' });
      cbNewQuiet.checked = true;
      const iNewFrom = h('input', { class: 'bw-q-time', type: 'time' });
      const iNewTo = h('input', { class: 'bw-q-time', type: 'time' });
      iNewFrom.value = '23:00';
      iNewTo.value = '08:00';
      const qForm = h('div', { class: 'bw-quiet active' },
        h('div', { class: 'bw-q-hd' }, '🌙 免打扰（推荐）'),
        h('div', { class: 'bw-q-row' }, h('label', {}, cbNewQuiet, '新目标默认开启')),
        h('div', { class: 'bw-q-row' }, '从', iNewFrom, '到', iNewTo),
        h('div', { class: 'bw-q-hint' }, '静默期间攒着，结束后自动补发（消息带 ⏳ 标记）'));
      form.append(qForm);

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
                quiet: {
                  enabled: cbNewQuiet.checked,
                  from: iNewFrom.value || '23:00',
                  to: iNewTo.value || '08:00',
                  mode: 'defer',
                },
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
