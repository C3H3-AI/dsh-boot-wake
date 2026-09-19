/**
 * dsh-boot-wake — 通用「重启自我唤醒 / 每日签到」插件
 *
 * 设计目标：任何工作区、任何会话，都能配置自动唤醒。
 *
 * 机制：
 *   1. 插件加载时记录当前 PID
 *   2. 与持久化的上次 PID 对比 → 不同 = DSH 重启过
 *   3. PID 变化 → 向配置的目标会话推送「重启唤醒」消息
 *   4. 日期变化 → 推送「每日签到」消息
 *   5. 去抖：每种消息每日每目标只发一次
 *
 * 配置：~/.dsh/boot-wake/config.json
 *
 * 实现说明：纯逻辑已抽到 ./core.js（可被 node:test 直接测试）。
 * 本文件只做 DSH 运行时装配 —— 对外行为（配置格式、API 路径 /api/boot-wake、
 * 消息格式）与重构前完全一致。
 */
import path from 'node:path';
import os from 'node:os';

import {
  DEFAULT_CONFIG,
  DEFAULT_REBOOT_MESSAGE,
  DEFAULT_QUIET,
  BOOT_CHECK_DELAYS,
  HISTORY_LIMIT,
  localDay,
  localTime,
  weekdayCn,
  renderTemplate,
  targetKey,
  activeTargets,
  resolveMessage,
  detectBoot,
  planWakes,
  validateTarget,
  validateHeartbeat,
  createJsonStore,
  createHistoryStore,
  makeHistoryEntry,
  appendHistory,
  normalizeHistory,
  createScheduler,
  executePlan,
  // ---- v0.4.0 免打扰 ----
  normalizeQuiet,
  defaultQuiet,
  validateQuiet,
  isQuietTime,
  nextQuietEnd,
  localIsoString,
  computeNextWake,
  normalizeDeferred,
  attachDeferred,
  planDeferred,
  applySkipMarks,
  withDeferredMark,
  DEFERRED_PREFIX,
} from './core.js';

// 重新导出，方便外部/测试直接引用
export {
  DEFAULT_CONFIG,
  DEFAULT_REBOOT_MESSAGE,
  DEFAULT_QUIET,
  HISTORY_LIMIT,
  localDay,
  localTime,
  weekdayCn,
  renderTemplate,
  targetKey,
  activeTargets,
  resolveMessage,
  detectBoot,
  planWakes,
  validateTarget,
  validateHeartbeat,
  createJsonStore,
  createHistoryStore,
  makeHistoryEntry,
  appendHistory,
  normalizeHistory,
  createScheduler,
  executePlan,
  normalizeQuiet,
  defaultQuiet,
  validateQuiet,
  isQuietTime,
  nextQuietEnd,
  localIsoString,
  computeNextWake,
  normalizeDeferred,
  attachDeferred,
  planDeferred,
  applySkipMarks,
  withDeferredMark,
  DEFERRED_PREFIX,
};

export const name = 'dsh-boot-wake';
export const inject = ['typertGateway', 'timer', 'webServer'];

const DSH_HOME = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const CONFIG_DIR = path.join(DSH_HOME, 'boot-wake');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const STATE_FILE = path.join(CONFIG_DIR, 'state.json');
const HISTORY_FILE = path.join(CONFIG_DIR, 'history.json');

const { readJson, writeJson } = createJsonStore();
const historyStore = createHistoryStore({ readJson, writeJson, limit: HISTORY_LIMIT });

/** 通过 gateway 向目标会话注入消息 */
function makeWakeSession(ctx) {
  return async (sessionId, text) => {
    const gateway = ctx.typertGateway ?? ctx.get?.('typertGateway');
    if (!gateway || typeof gateway.invoke !== 'function') {
      return { ok: false, error: 'typertGateway 不可用' };
    }
    try {
      const rpcId = globalThis.crypto?.randomUUID?.() ?? String(Date.now());
      const result = await gateway.invoke({
        namespace: 'session',
        method: 'prompt',
        args: {
          request: {
            requestId: rpcId,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          },
        },
      });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };
}

export function apply(ctx) {
  const STATUS = {
    lastTick: null,
    lastWakeAt: null,
    lastWakeTarget: null,
    lastError: null,
    bootDetected: false,
    wakeCount: 0,
    // ---- v0.4.0 免打扰 ----
    quietActive: false,      // 当前是否处于静默期（有顺延待发）
    deferredCount: 0,        // 顺延队列长度
    nextWake: null,          // { reason, at, quietUntil }
    lastQuietSkip: null,     // 最近一次因 skip 模式被跳过的记录
  };

  const wakeSession = makeWakeSession(ctx);

  /** 主检查逻辑 */
  const check = async () => {
    STATUS.lastTick = new Date().toISOString();
    try {
      const config = { ...DEFAULT_CONFIG, ...(await readJson(CONFIG_FILE, {})) };
      if (!config.enabled) return;
      if (activeTargets(config).length === 0) return;

      const state = await readJson(STATE_FILE, {});
      const myPid = process.pid;
      const today = localDay();
      const now = new Date();

      // [v0.4.0] 顺延队列：从 state.json 读回（重启不丢）
      const pendingBefore = normalizeDeferred(state.deferredList);

      const { plan, deferred, skipped, isReboot } = planWakes({
        config, state, myPid, today, now, deferredList: pendingBefore,
      });
      STATUS.bootDetected = isReboot;

      // [v0.4.0] 静默期补发：把到期的顺延条目并进本次执行
      const { due, remain, dropped } = planDeferred({
        deferredList: pendingBefore, targets: config.targets, now,
      });
      if (dropped.length) {
        ctx.logger?.info?.(`[boot-wake] 丢弃 ${dropped.length} 条失效的顺延消息（目标已删除/停用）`);
      }

      // 执行：仅成功的才写去抖标记（失败保留重试机会）
      const { sent, errors, marks } = await executePlan({
        plan: [...plan, ...due],
        marks: state.marks,
        myPid,
        today,
        send: wakeSession,
      });

      // [v0.4.0] skip 模式必须消费掉当天职责，否则出静默期后会落进 daily 分支
      // → "跳过"退化成"延后"，用户仍被打扰（这正是本版修掉的一个真实缺口）。
      const marksFinal = applySkipMarks(marks, skipped, today);

      // [v0.4.0] 只有**发送成功**的顺延条目才出队；失败的留在队列里下次重试
      const sentKeys = new Set(sent.filter((s) => s.deferred === true).map((s) => s.target));
      const nextDeferred = [...remain, ...deferred]
        .filter((e) => !sentKeys.has(e.key));

      state.marks = marksFinal;
      state.pid = myPid;
      state.lastSeen = new Date().toISOString();
      await writeJson(STATE_FILE, attachDeferred(state, nextDeferred));

      // 状态栏：静默期 / 顺延数量，供前端与日志观察
      STATUS.quietActive = nextDeferred.length > 0;
      STATUS.deferredCount = nextDeferred.length;
      STATUS.nextWake = computeNextWake({ targets: config.targets, now, deferred: nextDeferred });
      if (skipped.length) {
        STATUS.lastQuietSkip = { at: now.toISOString(), count: skipped.length };
      }

      // [v0.3.0] 记录唤醒历史（成功与失败都记），失败不影响主流程
      if (sent.length || errors.length) {
        void historyStore.recordPlan(HISTORY_FILE, { sent, errors }).catch((e) => {
          ctx.logger?.warn?.(`[boot-wake] 写历史失败: ${e?.message ?? e}`);
        });
      }

      if (sent.length) {
        STATUS.lastWakeAt = new Date().toISOString();
        STATUS.lastWakeTarget = sent[sent.length - 1].target;
        STATUS.wakeCount += sent.length;
        STATUS.lastError = null;
        ctx.logger?.info?.(`[boot-wake] 已唤醒 ${sent.length} 个目标: ${sent.map((s) => `${s.target}/${s.kind}${s.deferred ? '(顺延)' : ''}`).join(', ')}`);
      }
      if (skipped.length) {
        ctx.logger?.info?.(`[boot-wake] 免打扰静默中，跳过 ${skipped.length} 个目标（mode=skip）`);
      }
      if (deferred.length) {
        ctx.logger?.info?.(`[boot-wake] 免打扰静默中，攒下 ${deferred.length} 条唤醒，静默期结束后补发`);
      }
      if (errors.length) {
        STATUS.lastError = errors[0].error;
      }
    } catch (e) {
      STATUS.lastError = e.message;
      ctx.logger?.warn?.(`[boot-wake] 检查异常: ${e.message}`);
    }
  };

  /**
   * [v0.4.0] 单次顺延补发定时器。
   *
   * 为什么需要它：心跳间隔最长可达 1 小时（MAX_HEARTBEAT_MS），
   * 而静默期可能在两次心跳之间就结束了 —— 只靠心跳补发会让用户多等最多一小时。
   * 这里在**发现顺延队列非空**时，按最早解禁时刻安排一次精确定时唤醒。
   *
   * 注意：这个定时器只是"让补发更及时"的优化，**正确性不依赖它** ——
   * 即使它失效，下一次心跳也一定会补发（deferredList 持久化在 state.json 里）。
   */
  let deferredTimer = null;
  const cancelDeferredTimer = () => {
    // cordis 的 ctx.timeout() 返回 dispose 函数；原生 setTimeout 返回 handle。
    if (typeof deferredTimer === 'function') { try { deferredTimer(); } catch { /* 已释放 */ } }
    else if (deferredTimer != null && typeof clearTimeout === 'function') clearTimeout(deferredTimer);
    deferredTimer = null;
  };
  const scheduleDeferredCheck = () => {
    cancelDeferredTimer();
    void (async () => {
      try {
        const state = await readJson(STATE_FILE, {});
        const pending = normalizeDeferred(state.deferredList);
        if (pending.length === 0) return;
        const earliest = pending
          .map((e) => new Date(e.at).getTime())
          .filter((n) => Number.isFinite(n))
          .sort((a, b) => a - b)[0];
        if (!Number.isFinite(earliest)) return;
        // 留 2 秒余量，避免"刚好卡在边界"导致 released 判定为 false 再等一轮
        const delay = Math.max(2000, earliest - Date.now() + 2000);
        // 上限 1 小时：超长的一次性定时器在挂起/休眠后会失准，交给心跳兜底
        const capped = Math.min(delay, 3600000);
        if (typeof ctx.timer?.timeout === 'function') {
          deferredTimer = ctx.timer.timeout(() => { void check(); }, capped);
        } else if (typeof ctx.setTimeout === 'function') {
          deferredTimer = ctx.setTimeout(() => { void check(); }, capped);
        }
      } catch { /* 读失败交给心跳 */ }
    })();
  };

  // 每次心跳结束后，重新校准顺延补发定时器
  const checkAndReschedule = async () => {
    await check();
    scheduleDeferredCheck();
  };

  // 运行时读配置决定间隔（修复：原来用 DEFAULT_CONFIG，忽略用户配置）
  const timerApi = {
    // [v0.4.0] 传入 cordis 的 timer 服务（若可用），core 会优先用 timeout/interval
    // 这两个返回 dispose 函数的 API —— 历史上用 ctx.setTimeout + clearInterval(handle)
    // 是配错的（handle 是函数，clearInterval 什么也没清掉），这里顺带修正。
    ...(ctx.timer ?? {}),
    setTimeout: (...a) => (ctx.setTimeout ? ctx.setTimeout(...a) : setTimeout(...a)),
    setInterval: (...a) => (ctx.setInterval ? ctx.setInterval(...a) : setInterval(...a)),
    clearInterval: (h) => {
      if (typeof h === 'function') { try { h(); } catch { /* 已释放 */ } return; }
      if (ctx.clearInterval) ctx.clearInterval(h);
      else clearInterval(h);
    },
  };

  const scheduler = createScheduler({
    check: checkAndReschedule,
    timer: timerApi,
    logger: ctx.logger,
    delays: BOOT_CHECK_DELAYS,
  });
  scheduler.start();

  // 首次加载时按用户配置校正心跳间隔
  void (async () => {
    const config = { ...DEFAULT_CONFIG, ...(await readJson(CONFIG_FILE, {})) };
    const v = validateHeartbeat(config.heartbeatMs);
    if (v.ok && v.value !== scheduler.heartbeatMs) scheduler.setHeartbeat(v.value);
  })();

  // ============ HTTP API（GET 状态 / POST 操作）============
  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  const readBody = (req) => new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });

  try {
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (webServer?.register) {
      ctx.effect?.(() => webServer.register({
        kind: 'exact',
        path: '/api/boot-wake',
        handler: async (req, res) => {
          try {
            const config = { ...DEFAULT_CONFIG, ...(await readJson(CONFIG_FILE, {})) };
            const state = await readJson(STATE_FILE, {});

            // ---- POST：操作 ----
            if (req.method === 'POST') {
              const body = await readBody(req);
              const action = body.action ?? '';

              if (action === 'toggle') {
                config.enabled = !config.enabled;
                await writeJson(CONFIG_FILE, config);
                json(res, 200, { ok: true, enabled: config.enabled });
                return;
              }
              if (action === 'add') {
                const v = validateTarget(body.target ?? {});
                if (!v.ok) { json(res, 400, { ok: false, error: v.error }); return; }
                const t = v.target;
                config.targets = config.targets ?? [];
                const id = t.id ?? `t${Date.now().toString(36)}`;
                if (config.targets.some((x) => x.id === id)) { json(res, 400, { ok: false, error: 'id 已存在' }); return; }
                // [v0.4.0] 新目标默认开启免打扰（23:00-08:00, defer）
                //   ★ 只有「新添加」的走这个默认值；老配置里没有 quiet 字段的
                //     仍由 normalizeQuiet 视为关闭，升级不改变现有体验。
                let quiet = defaultQuiet();
                if (t.quiet !== undefined && t.quiet !== null) {
                  const vq = validateQuiet(t.quiet);
                  if (!vq.ok) { json(res, 400, { ok: false, error: vq.error }); return; }
                  quiet = vq.value;
                }
                config.targets.push({
                  id,
                  name: t.name ?? id,
                  sessionId: t.sessionId,
                  rebootMessage: resolveMessage(t.rebootMessage, DEFAULT_REBOOT_MESSAGE),
                  dailyMessage: t.dailyMessage ?? '',
                  enabled: t.enabled !== false,
                  quiet,
                });
                await writeJson(CONFIG_FILE, config);
                json(res, 200, { ok: true, id, quiet });
                return;
              }
              if (action === 'update') {
                const t = body.target ?? {};
                const idx = (config.targets ?? []).findIndex((x) => x.id === t.id);
                if (idx < 0) { json(res, 404, { ok: false, error: '目标不存在' }); return; }
                if (t.sessionId !== undefined) {
                  const v = validateTarget({ ...config.targets[idx], ...t });
                  if (!v.ok) { json(res, 400, { ok: false, error: v.error }); return; }
                }
                // [v0.4.0] quiet 走独立校验，避免把半截对象写进配置；
                //   并写入**归一化后**的值（补零 + mode 收敛），而不是原始输入，
                //   否则 '7:15' 这种写法会被原样落盘，前端 <input type=time> 读不回。
                const patch = { ...t };
                if (t.quiet !== undefined && t.quiet !== null) {
                  const vq = validateQuiet(t.quiet);
                  if (!vq.ok) { json(res, 400, { ok: false, error: vq.error }); return; }
                  patch.quiet = vq.value;
                }
                config.targets[idx] = { ...config.targets[idx], ...patch };
                await writeJson(CONFIG_FILE, config);
                // [v0.4.0] 关掉免打扰后，若队列里还有该目标的顺延消息 → 立刻补发，
                // 否则用户会看到"我已经关了免打扰，为什么还不发"。
                let flushed = 0;
                const st0 = await readJson(STATE_FILE, {});
                const pend = normalizeDeferred(st0.deferredList);
                if (pend.length) {
                  const remaining = [];
                  for (const e of pend) {
                    if (e.key === t.id && config.targets[idx]?.enabled !== false) {
                      const r = await wakeSession(e.sessionId, withDeferredMark(e.message));
                      void historyStore.record(HISTORY_FILE, makeHistoryEntry({
                        target: e.key, name: e.name, kind: e.kind, ok: r.ok, error: r.error, deferred: true,
                      })).catch(() => {});
                      if (r.ok) flushed += 1; else remaining.push(e);
                    } else {
                      remaining.push(e);
                    }
                  }
                  if (flushed > 0) await writeJson(STATE_FILE, attachDeferred(st0, remaining));
                }
                json(res, 200, { ok: true, flushed });
                return;
              }
              if (action === 'delete') {
                const id = body.id;
                const before = (config.targets ?? []).length;
                config.targets = (config.targets ?? []).filter((x) => x.id !== id);
                await writeJson(CONFIG_FILE, config);
                json(res, 200, { ok: true, removed: before - config.targets.length });
                return;
              }
              if (action === 'test') {
                // 立即测试唤醒（不写去抖标记）
                const id = body.id;
                const t = (config.targets ?? []).find((x) => x.id === id);
                if (!t) { json(res, 404, { ok: false, error: '目标不存在' }); return; }
                const kind = body.kind === 'daily' ? 'daily' : 'reboot';
                const msg = kind === 'daily'
                  ? resolveMessage(t.dailyMessage, '【测试】每日签到消息')
                  : resolveMessage(t.rebootMessage, '【测试】重启唤醒消息');
                // [v0.3.0] 测试消息同样渲染模板变量
                const r = await wakeSession(t.sessionId, renderTemplate(msg));
                // [v0.3.0] 手动测试也记入历史（kind 标记为 test，便于区分）
                void historyStore.record(HISTORY_FILE, makeHistoryEntry({
                  target: t.id, name: t.name, kind, ok: r.ok, error: r.error,
                })).catch(() => {});
                json(res, 200, { ok: r.ok, error: r.error });
                return;
              }
              if (action === 'interval') {
                const v = validateHeartbeat(body.value);
                if (!v.ok) { json(res, 400, { ok: false, error: v.error }); return; }
                config.heartbeatMs = v.value;
                await writeJson(CONFIG_FILE, config);
                scheduler.setHeartbeat(v.value);
                json(res, 200, { ok: true, heartbeatMs: v.value });
                return;
              }
              // [v0.3.0] 批量启用 / 停用所有目标
              if (action === 'enable-all' || action === 'disable-all') {
                const want = action === 'enable-all';
                const list = Array.isArray(config.targets) ? config.targets : [];
                let changed = 0;
                config.targets = list.map((t) => {
                  if (!t || typeof t !== 'object') return t;
                  const next = { ...t, enabled: want };
                  if ((t.enabled !== false) !== want) changed += 1;
                  return next;
                });
                await writeJson(CONFIG_FILE, config);
                json(res, 200, { ok: true, enabled: want, changed, total: config.targets.length });
                return;
              }
              // [v0.3.0] 清空唤醒历史
              if (action === 'clear-history') {
                await writeJson(HISTORY_FILE, []);
                json(res, 200, { ok: true, history: [] });
                return;
              }
              // [v0.4.0] 立即补发顺延队列（不等静默期结束）——
              //   给用户一个"我现在就想看到"的手动出口，也便于排查。
              if (action === 'flush-deferred') {
                const st = await readJson(STATE_FILE, {});
                const pend = normalizeDeferred(st.deferredList);
                const sentList = [];
                const remain = [];
                for (const e of pend) {
                  const r = await wakeSession(e.sessionId, withDeferredMark(e.message));
                  void historyStore.record(HISTORY_FILE, makeHistoryEntry({
                    target: e.key, name: e.name, kind: e.kind, ok: r.ok, error: r.error, deferred: true,
                  })).catch(() => {});
                  if (r.ok) sentList.push(e.key); else remain.push(e);
                }
                await writeJson(STATE_FILE, attachDeferred(st, remain));
                json(res, 200, { ok: true, sent: sentList.length, remain: remain.length });
                return;
              }
              json(res, 400, { ok: false, error: '未知操作: ' + action });
              return;
            }

            // ---- GET：状态 ----
            // [v0.3.0] 附带唤醒历史（读取失败降级为空数组，不影响其它字段）
            let history = [];
            try {
              history = await historyStore.load(HISTORY_FILE);
            } catch { history = []; }

            // [v0.4.0] 下次唤醒预告 —— 让前端能显示"当前静默期，下次唤醒 08:00"
            const pendingList = normalizeDeferred(state.deferredList);
            const nextWake = computeNextWake({
              targets: config.targets,
              now: new Date(),
              deferred: pendingList,
            });
            json(res, 200, {
              ok: true,
              status: STATUS,
              history,
              nextWake,
              config: {
                enabled: config.enabled,
                heartbeatMs: config.heartbeatMs,
                targets: (config.targets ?? []).map((t) => ({
                  id: t.id,
                  name: t.name,
                  sessionId: t.sessionId,
                  rebootMessage: t.rebootMessage,
                  dailyMessage: t.dailyMessage,
                  enabled: t.enabled !== false,
                  // [v0.4.0] 老配置没有 quiet → normalizeQuiet 返回 enabled:false（保持旧行为）
                  quiet: normalizeQuiet(t.quiet),
                })),
              },
              state: {
                pid: state.pid,
                lastSeen: state.lastSeen,
                marks: state.marks,
                deferredList: pendingList,
              },
            });
          } catch (e) {
            try { json(res, 500, { ok: false, error: e.message }); } catch { /* 连接已断 */ }
          }
        },
      }), 'boot-wake: api route');
    }
  } catch { /* webServer 不可用时跳过 */ }

  ctx.on?.('dispose', () => scheduler.stop());
}

export default { name, inject, apply };
