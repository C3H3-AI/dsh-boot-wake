/**
 * core.js — dsh-boot-wake 的可测试内核
 *
 * 这里放**纯逻辑**与**依赖注入的副作用逻辑**，不含任何 DSH 运行时耦合，
 * 因此可以被 node:test 直接 import 测试。
 *
 * index.js 只负责：拼装真实依赖（fs / ctx.timer / ctx.typertGateway /
 * ctx.webServer），然后调用本文件的工厂函数。对外行为（配置格式、
 * API 路径、消息格式）完全不变。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** 默认重启消息（与历史行为一致，勿改文案） */
export const DEFAULT_REBOOT_MESSAGE = '【自我唤醒】DSH已重启，agent上线。';

/** 心跳间隔允许范围（毫秒），与 HTTP API 的校验保持一致 */
export const MIN_HEARTBEAT_MS = 10000;
export const MAX_HEARTBEAT_MS = 3600000;

/** 首次检查的延迟序列（毫秒）—— 45/90/180 秒三次机会 */
export const BOOT_CHECK_DELAYS = [45000, 90000, 180000];

export const DEFAULT_CONFIG = {
  enabled: true,
  heartbeatMs: 60000,
  targets: [],
};

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

/** 本地日期 → YYYY-MM-DD（用本地时区，不用 toISOString，避免时区偏移） */
export function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 取目标的去抖键。id 缺失时退化为 sessionId。
 * @returns {string}
 */
export function targetKey(target) {
  return target?.id ?? target?.sessionId ?? '';
}

/**
 * 过滤出真正需要处理的目标：启用 + 有 sessionId。
 * @returns {Array<object>}
 */
export function activeTargets(config) {
  const list = Array.isArray(config?.targets) ? config.targets : [];
  return list.filter((t) => t && t.enabled !== false && Boolean(t.sessionId));
}

/**
 * 消息回退：空串 / 空白 / null / undefined 都回退到默认值。
 *
 * 注意：历史代码用 `??`，空串不会回退 → 会发送一条空消息。
 * 这里用 trim 判定，属于修复；正常配置下的输出与历史一致。
 */
export function resolveMessage(value, fallback = DEFAULT_REBOOT_MESSAGE) {
  if (typeof value === 'string' && value.trim() !== '') return value;
  return fallback;
}

/**
 * 判定本次进程相对上次记录是否重启。
 *
 * @param {number|undefined} prevPid  state.json 里记录的 PID
 * @param {number} myPid              当前 process.pid
 * @returns {{isReboot:boolean, isFirstRun:boolean}}
 */
export function detectBoot(prevPid, myPid) {
  const isFirstRun = prevPid === undefined || prevPid === null;
  const isReboot = !isFirstRun && prevPid !== myPid;
  return { isReboot, isFirstRun };
}

/**
 * 核心决策：给定 config / state / 当前 pid / 今天，算出**该发哪些消息**。
 *
 * 这是整个插件最重要的逻辑，纯函数、无副作用，因此可以被完整测试。
 *
 * 决策规则（与历史行为一致）：
 *   - 重启唤醒：isReboot 且 marks.bootPid !== myPid → 发 rebootMessage
 *   - 每日签到：非重启、非首次运行、marks.dailyDay !== today、
 *              且配置了 dailyMessage → 发 dailyMessage
 *   - 重启与签到**互斥**（历史行为，见 else-if）
 *
 * @returns {{plan: Array<{key:string,target:object,kind:'reboot'|'daily',message:string}>}}
 */
export function planWakes({ config, state, myPid, today }) {
  const targets = activeTargets(config);
  const { isReboot, isFirstRun } = detectBoot(state?.pid, myPid);
  const plan = [];

  for (const t of targets) {
    const key = targetKey(t);
    const marks = state?.marks?.[key] ?? {};

    if (isReboot && marks.bootPid !== myPid) {
      plan.push({
        key,
        target: t,
        kind: 'reboot',
        message: resolveMessage(t.rebootMessage, DEFAULT_REBOOT_MESSAGE),
      });
      continue; // 重启与签到互斥，保持历史行为
    }

    if (!isReboot && !isFirstRun && marks.dailyDay !== today && t.dailyMessage) {
      plan.push({
        key,
        target: t,
        kind: 'daily',
        message: resolveMessage(t.dailyMessage, DEFAULT_REBOOT_MESSAGE),
      });
    }
  }

  return { plan, isReboot, isFirstRun };
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

/** sessionId 形状：session- 开头 + 非空。宽松匹配以保持向后兼容 */
const SESSION_ID_RE = /^session-[A-Za-z0-9_-]{4,}$/;

/**
 * 校验一个待添加/更新的目标。
 * @returns {{ok:true, target:object}|{ok:false, error:string}}
 */
export function validateTarget(input, { existingIds = [] } = {}) {
  const t = input ?? {};
  if (typeof t !== 'object' || Array.isArray(t)) {
    return { ok: false, error: 'target 必须是对象' };
  }
  const sessionId = typeof t.sessionId === 'string' ? t.sessionId.trim() : '';
  if (!sessionId) return { ok: false, error: 'sessionId 必填' };
  if (!SESSION_ID_RE.test(sessionId)) {
    return { ok: false, error: 'sessionId 格式非法（应为 session-<id>）' };
  }
  if (t.id !== undefined && t.id !== null) {
    if (typeof t.id !== 'string' || t.id.trim() === '') {
      return { ok: false, error: 'id 必须是非空字符串' };
    }
  }
  return { ok: true, target: { ...t, sessionId } };
}

/** 校验心跳间隔 */
export function validateHeartbeat(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return { ok: false, error: '间隔必须是数字' };
  if (v < MIN_HEARTBEAT_MS || v > MAX_HEARTBEAT_MS) {
    return { ok: false, error: `间隔需在 ${MIN_HEARTBEAT_MS}-${MAX_HEARTBEAT_MS} 毫秒之间` };
  }
  return { ok: true, value: v };
}

// ---------------------------------------------------------------------------
// 带 I/O 的工厂
// ---------------------------------------------------------------------------

/**
 * 创建「串行化 + 原子」的 JSON 读写器。
 *
 * 修复历史 bug：并发写 state.json →
 *   ENOENT: rename 'state.json.tmp' -> 'state.json'
 * 根因：多个 check（45/90/180 定时器 + 心跳）并发写同一文件，
 *       先完成者把 tmp rename 掉，后完成者 rename 时源文件已不存在。
 * 修法：① 写锁串行化 ② 唯一 tmp 名 ③ ENOENT 时降级直写重试
 *
 * 注意：锁链用 .catch 兜底，保证一次失败不会让后续写永久 brick。
 *
 * @param {{fsMod?: object}} [opts] 注入 fs/promises 以便测试
 */
export function createJsonStore({ fsMod = fs } = {}) {
  let lock = Promise.resolve();

  async function readJson(file, fallback) {
    try {
      const raw = await fsMod.readFile(file, 'utf8');
      return JSON.parse(raw);
    } catch {
      // 文件不存在 / JSON 解析失败 / 权限问题 → 一律降级
      return fallback;
    }
  }

  function writeJson(file, data) {
    const task = lock.then(async () => {
      await fsMod.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const payload = JSON.stringify(data, null, 2);
      try {
        await fsMod.writeFile(tmp, payload);
        await fsMod.rename(tmp, file);
      } catch (e) {
        // 清理残留 tmp，避免污染目录
        try { await fsMod.unlink(tmp); } catch { /* 已不存在 */ }
        if (e && e.code === 'ENOENT') {
          // 竞争导致 tmp 消失 → 直接写目标文件
          await fsMod.writeFile(file, payload);
          return;
        }
        throw e;
      }
    });
    // 锁链不断裂：失败只记录，不阻塞后续写
    lock = task.catch((e) => {
      console.warn?.(`[boot-wake] writeJson 失败: ${e?.message ?? e}`);
    });
    return task;
  }

  return { readJson, writeJson };
}

/**
 * 创建调度器：首次延迟 + 心跳。
 *
 * @param {{check:Function, timer:{setTimeout:Function,setInterval:Function,clearInterval?:Function},
 *          logger?:object, delays?:number[], heartbeatMs?:number}} opts
 */
export function createScheduler({
  check,
  timer,
  logger,
  delays = BOOT_CHECK_DELAYS,
  heartbeatMs = DEFAULT_CONFIG.heartbeatMs,
}) {
  let interval = null;
  let started = false;
  let currentMs = heartbeatMs;

  function start() {
    if (started) return false;
    started = true;
    for (const d of delays) {
      timer.setTimeout(() => { void check(); }, d);
    }
    interval = timer.setInterval(() => { void check(); }, currentMs);
    logger?.info?.('[boot-wake] 插件已加载');
    return true;
  }

  function setHeartbeat(ms) {
    currentMs = ms;
    if (interval != null && timer.clearInterval) {
      timer.clearInterval(interval);
      interval = timer.setInterval(() => { void check(); }, ms);
    }
    return currentMs;
  }

  function stop() {
    if (interval != null && timer.clearInterval) timer.clearInterval(interval);
    interval = null;
  }

  return { start, stop, setHeartbeat, get started() { return started; }, get heartbeatMs() { return currentMs; } };
}

/**
 * 执行唤醒计划：逐个发送，**仅成功的才写去抖标记**。
 *
 * 修复历史 bug：发送失败仍写 bootPid → 该 PID 周期内不再重试。
 * 现在的语义：失败不写标记，下次心跳自然重试。
 *
 * @returns {{sent:Array, errors:Array, marks:object}}
 */
export async function executePlan({ plan, marks, myPid, today, send }) {
  const nextMarks = { ...(marks ?? {}) };
  const sent = [];
  const errors = [];

  for (const item of plan) {
    const r = await send(item.target.sessionId, item.message);
    const m = { ...(nextMarks[item.key] ?? {}) };
    if (r && r.ok) {
      if (item.kind === 'reboot') {
        m.bootPid = myPid;
        // [修复 2026-09-19] 重启当天不再补发 dailyMessage
        // 原因：reboot 分支原本只写 bootPid，下次心跳 isReboot 变 false
        //       就落进 daily 分支 → 45 秒后重复打扰（"为什么有两次唤醒"的根因之一）
        // 语义：重启唤醒已经完成了当天的"叫醒"职责，签到无需再发
        m.dailyDay = today;
      } else {
        m.dailyDay = today;
      }
      nextMarks[item.key] = m;
      sent.push({ target: item.key, kind: item.kind });
    } else {
      errors.push({ target: item.key, kind: item.kind, error: r?.error ?? 'unknown' });
    }
  }

  return { sent, errors, marks: nextMarks };
}
