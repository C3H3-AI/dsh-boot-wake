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
} from './core.js';

// 重新导出，方便外部/测试直接引用
export {
  DEFAULT_CONFIG,
  DEFAULT_REBOOT_MESSAGE,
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

      const { plan, isReboot } = planWakes({ config, state, myPid, today });
      STATUS.bootDetected = isReboot;

      // 执行：仅成功的才写去抖标记（失败保留重试机会）
      const { sent, errors, marks } = await executePlan({
        plan,
        marks: state.marks,
        myPid,
        today,
        send: wakeSession,
      });

      state.marks = marks;
      state.pid = myPid;
      state.lastSeen = new Date().toISOString();
      await writeJson(STATE_FILE, state);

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
        ctx.logger?.info?.(`[boot-wake] 已唤醒 ${sent.length} 个目标: ${sent.map((s) => `${s.target}/${s.kind}`).join(', ')}`);
      }
      if (errors.length) {
        STATUS.lastError = errors[0].error;
      }
    } catch (e) {
      STATUS.lastError = e.message;
      ctx.logger?.warn?.(`[boot-wake] 检查异常: ${e.message}`);
    }
  };

  // 运行时读配置决定间隔（修复：原来用 DEFAULT_CONFIG，忽略用户配置）
  const timerApi = {
    setTimeout: (...a) => (ctx.setTimeout ? ctx.setTimeout(...a) : setTimeout(...a)),
    setInterval: (...a) => (ctx.setInterval ? ctx.setInterval(...a) : setInterval(...a)),
    clearInterval: (h) => (ctx.clearInterval ? ctx.clearInterval(h) : clearInterval(h)),
  };

  const scheduler = createScheduler({
    check,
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
                config.targets.push({
                  id,
                  name: t.name ?? id,
                  sessionId: t.sessionId,
                  rebootMessage: resolveMessage(t.rebootMessage, DEFAULT_REBOOT_MESSAGE),
                  dailyMessage: t.dailyMessage ?? '',
                  enabled: t.enabled !== false,
                });
                await writeJson(CONFIG_FILE, config);
                json(res, 200, { ok: true, id });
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
                config.targets[idx] = { ...config.targets[idx], ...t };
                await writeJson(CONFIG_FILE, config);
                json(res, 200, { ok: true });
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
              json(res, 400, { ok: false, error: '未知操作: ' + action });
              return;
            }

            // ---- GET：状态 ----
            // [v0.3.0] 附带唤醒历史（读取失败降级为空数组，不影响其它字段）
            let history = [];
            try {
              history = await historyStore.load(HISTORY_FILE);
            } catch { history = []; }
            json(res, 200, {
              ok: true,
              status: STATUS,
              history,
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
                })),
              },
              state: { pid: state.pid, lastSeen: state.lastSeen, marks: state.marks },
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
