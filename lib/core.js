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

/** 唤醒历史环形缓冲容量（v0.3.0） */
export const HISTORY_LIMIT = 50;

/** 免打扰默认时段（v0.4.0）：23:00 → 次日 08:00 */
export const DEFAULT_QUIET_FROM = '23:00';
export const DEFAULT_QUIET_TO = '08:00';
/** 免打扰默认模式：延后到静默期结束后补发 */
export const DEFAULT_QUIET_MODE = 'defer';

/**
 * 新目标的默认免打扰配置（v0.4.0）。
 *
 * ★ 设计决策：**新添加**的 target 默认开启免打扰（23:00-08:00, defer）。
 *   理由：保护用户 —— 不需要他先想到要配，凌晨 3 点重启不会被吵醒；
 *   真想半夜被叫醒的人可以自己关掉。
 *
 * ★ 向前兼容：老配置文件里**没有** quiet 字段的目标 → 一律视为**关闭**
 *   （保持升级前的行为），由 `normalizeQuiet()` 负责。绝不在加载时偷偷开启，
 *   否则升级会突然改变现有用户的体验。
 */
export const DEFAULT_QUIET = Object.freeze({
  enabled: true,
  from: DEFAULT_QUIET_FROM,
  to: DEFAULT_QUIET_TO,
  mode: DEFAULT_QUIET_MODE,
});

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

/** 本地时间 → HH:mm（24 小时制，补零） */
export function localTime(d = new Date()) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 中文星期名，索引与 Date#getDay() 对齐（0 = 星期日） */
const WEEKDAY_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** 本地星期 → 中文（如「星期六」） */
export function weekdayCn(d = new Date()) {
  return WEEKDAY_CN[d.getDay()] ?? '';
}

// ---------------------------------------------------------------------------
// 免打扰（静默时段）—— v0.4.0
//
// ★ 全部使用**本地时间**：用户写的 23:00 指的是他手表上的 23:00，
//   不是 UTC 23:00。因此这里绝不用 toISOString() 做时间比较。
// ---------------------------------------------------------------------------

/** 严格 HH:mm（00-23:00-59），带格式校验 */
const HHMM_STRICT_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** 宽松 HH:mm，用于归一化：允许 H:mm / H:m */
const HHMM_LOOSE_RE = /^(\d{1,2}):(\d{1,2})$/;

/**
 * 把 "H:m" 宽松写法补零成 "HH:mm"；非法输入返回 null。
 * @returns {string|null}
 */
export function normalizeHHMM(value) {
  if (typeof value !== 'string') return null;
  const m = HHMM_LOOSE_RE.exec(value.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** "HH:mm" → 自当日 00:00 起的分钟数；非法输入返回 null */
export function parseHHMM(value) {
  const s = normalizeHHMM(value);
  if (s === null) return null;
  return Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
}

/** 自当日 00:00 起的分钟数 → "HH:mm" */
export function minutesToHHMM(minutes) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * 归一化一个 quiet 配置块。
 *
 * ★ 向前兼容（本版最重要的约定）：
 *   - `quiet` 为 undefined / null / 非对象 → 返回 `{enabled:false, ...默认}`，
 *     即**老配置（没有 quiet 字段）视为关闭**，行为与 v0.3.0 完全一致。
 *   - 提供了对象但 `enabled` 不是 true → `enabled:false`（只有显式 true 才开）。
 *   - `from` / `to` 非法 → 回退默认值；`mode` 只认 "skip"，其余一律 "defer"。
 *
 * @param {object|undefined|null} quiet
 * @returns {{enabled:boolean, from:string, to:string, mode:'defer'|'skip'}}
 */
export function normalizeQuiet(quiet) {
  const fallback = {
    enabled: false,
    from: DEFAULT_QUIET_FROM,
    to: DEFAULT_QUIET_TO,
    mode: DEFAULT_QUIET_MODE,
  };
  if (!quiet || typeof quiet !== 'object' || Array.isArray(quiet)) return fallback;
  return {
    enabled: quiet.enabled === true,
    from: normalizeHHMM(quiet.from) ?? DEFAULT_QUIET_FROM,
    to: normalizeHHMM(quiet.to) ?? DEFAULT_QUIET_TO,
    mode: quiet.mode === 'skip' ? 'skip' : DEFAULT_QUIET_MODE,
  };
}

/**
 * 构造一个「新目标」的默认免打扰配置（**开启**状态）。
 * 与 normalizeQuiet 的区别：后者面对缺失字段按"关闭"处理（老配置兼容），
 * 这个函数用于「新增目标」路径，主动给出受保护的默认值。
 */
export function defaultQuiet() {
  return { ...DEFAULT_QUIET };
}

/**
 * 判断某个本地时刻是否落在静默期内。
 *
 * 跨午夜正确处理（from > to，如 23:00 → 08:00）：
 *   - 同一天内  (from <  to)：[from, to)        —— to 视为"已经醒来"
 *   - 跨午夜    (from >  to)：[from, 24:00) ∪ [00:00, to)
 *   - from === to          ：**空区间**（绝不静默）—— 避免用户误填 08:00→08:00
 *                            导致全天静默（那会让插件看起来"完全坏了"）
 *
 * 边界约定：起点**含**（23:00 整已静默），终点**不含**（08:00 整已可唤醒）。
 *
 * @param {Date} now 当前时间（本地时区语义）
 * @param {{from:string,to:string}|string} quiet 配置块，或直接给 from（to 由第二参给）
 * @param {string} [to]
 * @returns {boolean}
 */
export function isQuietTime(now, quiet, to) {
  const cfg = typeof quiet === 'object' && quiet !== null ? quiet : { from: quiet, to };
  const from = parseHHMM(cfg?.from);
  const toMin = parseHHMM(cfg?.to);
  if (from === null || toMin === null) return false;      // 配置坏了 → 不静默（宁可多叫，不可失联）
  if (from === toMin) return false;                       // 空区间

  const cur = now.getHours() * 60 + now.getMinutes();
  if (from < toMin) return cur >= from && cur < toMin;     // 同一天内
  return cur >= from || cur < toMin;                       // 跨午夜
}

/**
 * 求当前静默期的**结束时刻**（下一次本地 `to` 时刻）。
 *
 * 只在 `isQuietTime(now, quiet) === true` 时有意义。
 *
 * 实现要点：必须用 Date 的**日期分量**逐日推进来构造时间点，
 * 不能简单地把时间戳加上固定毫秒数 —— 否则跨 DST 的时区会偏移一小时。
 *
 * @returns {Date|null}
 */
export function nextQuietEnd(now, quiet) {
  const cfg = normalizeQuiet(
    typeof quiet === 'object' && quiet !== null
      ? { enabled: true, ...quiet }
      : { enabled: true, from: quiet },
  );
  const toMin = parseHHMM(cfg.to);
  if (toMin === null) return null;

  const cur = now.getHours() * 60 + now.getMinutes();
  for (const addDay of [0, 1]) {
    const d = new Date(
      now.getFullYear(), now.getMonth(), now.getDate() + addDay,
      Math.floor(toMin / 60), toMin % 60, 0, 0,
    );
    // 严格晚于"当前这一分钟"才算未来的终点
    if (d.getTime() > now.getTime()) return d;
    void cur;
  }
  return null;
}

/**
 * 静默期结束后补发时，消息前面的标记（★ defer 的可追溯性）。
 * 用户可以据此分辨"这是攒下来的唤醒，不是刚重启"。
 */
export const DEFERRED_PREFIX = '⏳【免打扰顺延】';

/**
 * 为顺延消息加前缀。幂等：已带前缀则原样返回（避免多轮攒后刷成两层）。
 */
export function withDeferredMark(message, prefix = DEFERRED_PREFIX) {
  const text = typeof message === 'string' ? message : '';
  if (text.startsWith(prefix)) return text;
  return `${prefix}${text}`;
}

/**
 * 给一个 Date 生成**带本地时区偏移**的 ISO 8601 字符串。
 *
 * 设计文档要求 `nextWake.at` 形如 `2026-09-20T08:00:00+08:00`。
 * ECMAScript 没有直接 API，必须手工拼偏移量。
 * （这里显式用 getTimezoneOffset，而不是 toISOString —— 后者的结果永远是 UTC。）
 *
 * @param {Date} d
 * @returns {string}
 */
export function localIsoString(d) {
  const offMin = -d.getTimezoneOffset();          // CST(+8) → 480
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const off = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return (
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` +
    `T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}${off}`
  );
}

/**
 * 计算「下次唤醒预告」—— 供前端展示，让用户心里有底。
 *
 * 三种情况：
 *   ① 有顺延待发（deferred.length > 0）→ at = 该条目记录的解禁时刻
 *   ② 当前处于静默期            → at = 本次静默期结束时刻
 *   ③ 都没命中（会正常立刻唤醒） → reason="下次重启或新的一天"，at=null
 *
 * ★ 已知局限（不是 bug，但必须讲清楚）：
 *   "下次系统重启"的时刻**本质不可预知**，所以情况 ③ 的 at 只能为 null，
 *   前端应显示为文案而不是一个假的时间点。
 *
 * @param {{targets?:Array, now?:Date, deferred?:Array}} p
 * @returns {{reason:string, at:string|null, quietUntil:string|null}}
 */
export function computeNextWake({ targets = [], now = new Date(), deferred = [] } = {}) {
  const list = Array.isArray(targets) ? targets : [];
  const pending = (Array.isArray(deferred) ? deferred : []).filter(
    (e) => e && typeof e.at === 'string' && e.at !== '',
  );

  // ① 有攒着的消息 → 预告它的解禁时刻
  if (pending.length > 0) {
    const earliest = pending
      .slice()
      .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())[0];
    return { reason: '免打扰结束后顺延唤醒', at: earliest.at, quietUntil: null };
  }

  // ② 有目标正处于静默期 → 预告静默期结束时刻
  const quietOnes = list.map((t) => normalizeQuiet(t?.quiet)).filter((q) => q.enabled);
  if (quietOnes.length === 0) {
    return { reason: '下次重启或新的一天', at: null, quietUntil: null };
  }

  let soonest = null;
  for (const q of quietOnes) {
    if (!isQuietTime(now, q)) continue;
    const end = nextQuietEnd(now, q);
    if (end && (soonest === null || end.getTime() < soonest.getTime())) soonest = end;
  }
  if (soonest === null) {
    return { reason: '下次重启或新的一天', at: null, quietUntil: null };
  }
  const iso = localIsoString(soonest);
  return { reason: '静默期结束后', at: iso, quietUntil: iso };
}


/**
 * 判定"日类型"标签（用于 {dayType} 模板变量）
 *
 * 默认规则（可在 config 里覆盖）：
 *   周六/周日 → dayTypeRule.weekend（默认「休市日」）
 *   周一~周五 → dayTypeRule.weekday（默认「交易日」）
 *
 * 为什么不做节假日判断：
 *   A股节假日需要真实交易日历（每年变化），把它塞进通用插件会引入
 *   业务耦合与维护负担。需要精确判断的用户应配置 dayTypeRule，
 *   或由业务侧（如交易引擎）在生成消息时直接写好文案。
 *
 * @param {Date} now
 * @param {{weekend?:string, weekday?:string}} rule
 * @returns {string}
 */
export function dayType(now = new Date(), rule = {}) {
  const isWeekend = now.getDay() === 0 || now.getDay() === 6;
  const fallback = isWeekend ? '休市日' : '交易日';
  const cfg = rule && typeof rule === 'object' ? rule : {};
  const raw = isWeekend ? cfg.weekend : cfg.weekday;
  const label = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  return label;
}

/**
 * 消息模板渲染（v0.3.0，v0.5.0 增加 {dayType}）。
 *
 * 支持的占位符：
 *   {time}    → 14:30
 *   {date}    → 2026-09-19
 *   {weekday} → 星期六
 *   {dayType} → 交易日 / 休市日（见 dayType()，可由 rule 覆盖）
 *
 * 规则：
 *   1. 转义优先：`{{time}}` → 字面量 `{time}`（不被替换）。
 *      奇数个连续 `{` 才触发转义，`{{{time}}}` → `{14:30}`。
 *   2. 未知变量**保持原样**（不替换为空串），避免静默吞掉用户文案。
 *   3. 非字符串输入原样返回（不做任何转换）。
 *
 * @param {string} text 原始消息
 * @param {Date} [now]  注入当前时间，便于测试
 * @param {{weekend?:string, weekday?:string}} [rule] {dayType} 的自定义标签
 * @returns {string}
 */
export function renderTemplate(text, now = new Date(), rule = {}) {
  if (typeof text !== 'string') return text;
  const vars = {
    time: localTime(now),
    date: localDay(now),
    weekday: weekdayCn(now),
    dayType: dayType(now, rule),   // [v0.5] 交易日/休市日 —— 可配置
  };

  // 单趟扫描，逐个 token 消费，避免二次替换（转义产物不会再被当模板）。
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '{') {
      out += text[i];
      i += 1;
      continue;
    }

    // 1) 转义：`{{...}}` → 字面量 `{...}`（整体消费，内部不做任何替换）
    //    例：`{{time}}` → `{time}`；`{{not a var}}` → `{not a var}`
    //    未闭合的 `{{`（找不到 `}}`）→ 退化为普通文本，不吞掉后续内容。
    if (text[i + 1] === '{') {
      const end = text.indexOf('}}', i + 2);
      if (end !== -1) {
        out += `{${text.slice(i + 2, end)}}`;
        i = end + 2;
        continue;
      }
    }

    // 2) 占位符：`{name}`，仅已知变量才替换；未知变量整体原样保留
    const m = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(text.slice(i));
    if (m && Object.prototype.hasOwnProperty.call(vars, m[1])) {
      out += vars[m[1]];
      i += m[0].length;
      continue;
    }

    // 3) 其它 `{` 一律字面量输出
    out += '{';
    i += 1;
  }
  return out;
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
 * [v0.4.0] 免打扰闸门（在上述规则**之后**叠加，不改变上面的判定本身）：
 *   - quiet 未配置 / enabled !== true → 原样进 plan（老行为，一个字节都不变）
 *   - 处于静默期 + mode="defer"       → 不进 plan，改放进 **deferred**（攒着）
 *   - 处于静默期 + mode="skip"        → 直接丢弃（当天不再发）
 *
 * ★ 重要：defer / skip 都**不写去抖标记**。
 *   这样静默期结束后 marks 仍显示"今天没发过"，
 *   补发由 deferredList + planDeferred 负责，两者合起来恰好发一次。
 *
 * @returns {{plan: Array, deferred: Array, skipped: Array, isReboot: boolean, isFirstRun: boolean}}
 */
export function planWakes({ config, state, myPid, today, now, deferredList }) {
  const targets = activeTargets(config);
  const { isReboot, isFirstRun } = detectBoot(state?.pid, myPid);
  const at = now ?? new Date();
  const plan = [];
  const deferred = [];
  const skipped = [];

  // [v0.4.0] 该目标是否已有顺延待发条目（有就不再重复攒，避免多轮心跳攒出一堆重复消息）
  const pendingKeys = new Set(
    (Array.isArray(deferredList) ? deferredList : [])
      .filter((e) => e && typeof e === 'object')
      .map((e) => String(e.key ?? e.target ?? '')),
  );

  /** 免打扰闸门：返回 'send' | 'defer' | 'skip'。target 显式传入，不依赖循环变量 */
  const gate = (target, kind, message) => {
    const q = normalizeQuiet(target?.quiet);
    if (!q.enabled || !isQuietTime(at, q)) return 'send';
    if (q.mode === 'skip') return 'skip';
    return 'defer';
  };

  for (const t of targets) {
    const key = targetKey(t);
    const marks = state?.marks?.[key] ?? {};

    let kind = null;
    let raw = null;
    if (isReboot && marks.bootPid !== myPid) {
      // [新增 2026-09-20] 重启唤醒冷却
      // 实测：今天 08:33/08:37/08:39 连续唤醒同一 agent 5 次
      // —— 每次重启 PID 都变，bootPid !== myPid 恒成立。
      // 而该 agent 待办为空，每次只会回一句『无需处理』。
      const cooldownMs = Number.isFinite(t.rebootCooldownMs)
        ? t.rebootCooldownMs : DEFAULT_REBOOT_COOLDOWN_MS;
      const lastAt = marks.lastRebootAt ? Date.parse(marks.lastRebootAt) : NaN;
      if (Number.isFinite(lastAt) && at.getTime() - lastAt < cooldownMs) {
        continue;   // 冷却中：跳过本次重启唤醒
      }
      kind = 'reboot';
      raw = resolveMessage(t.rebootMessage, DEFAULT_REBOOT_MESSAGE);
    } else if (!isReboot && !isFirstRun && marks.dailyDay !== today && t.dailyMessage) {
      kind = 'daily';
      raw = resolveMessage(t.dailyMessage, DEFAULT_REBOOT_MESSAGE);
    }
    if (kind === null) continue;

    // [v0.3.0] 模板变量在此渲染：{time}/{date}/{weekday}
    // [修复 2026-09-20] 透传 target.dayTypeRule —— 此前只写在文档里、从未接线，
    // 用户配置会被静默忽略（代码审查发现）。现改为真实生效。
    const message = renderTemplate(raw, at, t.dayTypeRule);
    const verdict = gate(t, kind, message);

    if (verdict === 'send') {
      plan.push({ key, target: t, kind, message, at: at.toISOString() });
      continue;
    }
    if (verdict === 'skip') {
      // ★ 关键：skip 表示"当天不再打扰"，因此必须**消费掉当天的唤醒职责**，
      //   否则重启当天在静默期 skip 了 reboot，等出静默期后落到 daily 分支
      //   → 用户还是会在 08:00 被叫醒，skip 形同虚设。
      //   这里通过 skipMarks 让调用方写下 dailyDay（当天静默），但不写 bootPid
      //   （bootPid 只由真正发出的重启唤醒写）。
      skipped.push({
        key, target: t, name: t.name ?? '', kind, message, reason: 'quiet-skip',
        // 供 executePlan / 调用方落盘：标记该 key 当天已处理
        consumeDaily: today,
      });
      continue;
    }
    // defer：已经攒过同一目标就不再重复入队
    if (pendingKeys.has(key)) continue;
    deferred.push({
      key,
      target: key,
      name: t.name ?? '',
      sessionId: t.sessionId,
      kind,
      message,
      deferred: true,
      at: localIsoString(nextQuietEnd(at, normalizeQuiet(t.quiet)) ?? at),
    });
  }

  return { plan, deferred, skipped, isReboot, isFirstRun };
}

// ---------------------------------------------------------------------------
// 顺延队列（defer 模式）—— v0.4.0
// ---------------------------------------------------------------------------

/**
 * 把 skip 结果转成去抖标记（返回**新对象**，不就地修改）。
 *
 * ★ 语义：mode="skip" 表示"这个静默期内的唤醒直接放弃，当天不再补"。
 *   因此必须写 dailyDay 消费掉当天职责；否则出静默期后会落进 daily 分支，
 *   skip 就变成了 defer（用户仍然被打扰一次）。
 *
 * 注意：**不写 bootPid** —— bootPid 只由真正发出的 reboot 唤醒写，
 * 保持"没发成功就不算发过"的既有不变量。
 *
 * @param {object} marks  现有 marks
 * @param {Array} skipped  planWakes 返回的 skipped 列表
 * @param {string} today
 * @returns {object} 新的 marks
 */
export function applySkipMarks(marks, skipped, today) {
  const next = { ...(marks ?? {}) };
  for (const s of Array.isArray(skipped) ? skipped : []) {
    if (!s || !s.key) continue;
    next[s.key] = { ...(next[s.key] ?? {}), dailyDay: s.consumeDaily ?? today };
  }
  return next;
}

/** 顺延队列上限，防止配置文件被改坏后无限增长 */
/** 重启唤醒冷却（毫秒）：同一目标在此时间内不重复唤醒 */
export const DEFAULT_REBOOT_COOLDOWN_MS = 10 * 60 * 1000;

export const DEFERRED_LIMIT = 50;

/**
 * 归一化从 state.json 读到的顺延队列。
 * 丢弃畸形条目（无 key / 无 sessionId / 无 message），保证补发时不会发出空消息。
 *
 * @returns {Array<object>}
 */
export function normalizeDeferred(list, limit = DEFERRED_LIMIT) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFERRED_LIMIT;
  const arr = Array.isArray(list) ? list : [];
  const clean = arr
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      key: String(e.key ?? e.target ?? ''),
      target: String(e.target ?? e.key ?? ''),
      name: String(e.name ?? ''),
      sessionId: String(e.sessionId ?? ''),
      kind: e.kind === 'daily' ? 'daily' : 'reboot',
      message: String(e.message ?? ''),
      deferred: true,
      at: typeof e.at === 'string' && e.at ? e.at : new Date().toISOString(),
    }))
    .filter((e) => e.key !== '' && e.sessionId !== '' && e.message !== '');
  return clean.length > cap ? clean.slice(clean.length - cap) : clean;
}

/**
 * 把顺延队列并入 state 对象（返回**新对象**，不就地修改）。
 *
 * 队列为空时**删除** deferredList 字段 —— 保持 state.json 与 v0.3.0 格式一致，
 * 让"没有使用免打扰"的用户磁盘上不多出一个字段。
 */
export function attachDeferred(state, list) {
  const next = { ...(state ?? {}) };
  const clean = normalizeDeferred(list);
  if (clean.length === 0) delete next.deferredList;
  else next.deferredList = clean;
  return next;
}

/**
 * 决定顺延队列里**哪些现在可以补发**。
 *
 * 解禁条件（**优先级从上到下**，先命中先返回）：
 *   ① 该目标**关掉了免打扰**（quiet.enabled 为假）
 *      → 立刻放行。用户明确表示"不要静默"，扣着消息就是 bug。
 *   ② 该目标当前**处于静默期内**
 *      → **一律不发**，继续留队。静默期的含义就是"现在别吵我"，
 *        这也是"防提前叫醒"的硬保证：即使用户事后把 to 从 08:00 改到 12:00，
 *        10:00 时人还在静默期，就绝不能因为"旧的 at 已经过了"而发出去。
 *   ③ 其余情况（开着免打扰，但当前不在其时段内 —— 时段已过去）
 *      → 放行，避免陈旧条目被永久卡住。
 *
 * ★ 为什么不能用 "at <= now" 单独决定放行：
 *   at 是**攒下当时**按旧配置算出的解禁时刻，用户事后改配置会让它过期。
 *   "当前是否在静默期"才是用户真实意图的即时表达，两者冲突时以后者为准。
 *   所以 at 只用来做**预告**（nextWake），不作为放行的充分条件。
 *
 * 另外：目标已被删除 / 停用 / 没有 sessionId → 条目直接丢弃（避免死条目永久堆积）。
 *
 * @returns {{due:Array, remain:Array, dropped:Array}}
 */
export function planDeferred({ deferredList, targets, now = new Date() }) {
  const list = normalizeDeferred(deferredList);
  const byKey = new Map(
    (Array.isArray(targets) ? targets : [])
      .filter((t) => t && typeof t === 'object')
      .map((t) => [String(t.id ?? t.sessionId ?? ''), t]),
  );

  const due = [];
  const remain = [];
  const dropped = [];

  for (const e of list) {
    const t = byKey.get(e.key);
    if (!t || t.enabled === false || !t.sessionId) {
      dropped.push(e);
      continue;
    }
    const q = normalizeQuiet(t.quiet);

    // ① 免打扰已关闭 → 立刻放行
    if (!q.enabled) { due.push({ ...e, target: t }); continue; }

    // ② 仍在静默期内 → 一律扣着，等静默期真正结束
    if (isQuietTime(now, q)) { remain.push(e); continue; }

    // ③ 开着免打扰但当前不在时段内 → 放行，防止永久卡住
    due.push({ ...e, target: t });
  }

  return { due, remain, dropped };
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
/**
 * 校验 dayTypeRule 配置（{weekday?: string, weekend?: string}）
 *
 * 只校验不强制：用户可能只想覆盖其中一天。
 * 非法项直接丢弃（回退默认标签），而不是让整条配置失败。
 *
 * @param {*} rule
 * @returns {{weekday?:string, weekend?:string}}
 */
export function validateDayTypeRule(rule) {
  if (!rule || typeof rule !== 'object') return {};
  const out = {};
  for (const k of ['weekday', 'weekend']) {
    const v = rule[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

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

/**
 * 校验一个 quiet 配置块（v0.4.0）。
 *
 * 严格程度刻意区分：
 *   - `enabled`   不是布尔 → 拒绝（避免 "true"/1 之类的静默歧义）
 *   - `mode`      不是 defer/skip → 拒绝
 *   - `from`/`to` 非法时间   → 拒绝（这是用户直接可见的输入，必须报错而不是悄悄回退）
 *
 * 返回 normalized（已补零、已归一），调用方应存储 normalized 而不是原始输入。
 *
 * @returns {{ok:true, value:object}|{ok:false, error:string}}
 */
export function validateQuiet(input) {
  const q = input;
  if (!q || typeof q !== 'object' || Array.isArray(q)) {
    return { ok: false, error: 'quiet 必须是对象' };
  }
  if (typeof q.enabled !== 'boolean') {
    return { ok: false, error: 'quiet.enabled 必须是布尔值' };
  }
  const from = normalizeHHMM(q.from);
  const to = normalizeHHMM(q.to);
  if (from === null) return { ok: false, error: 'quiet.from 格式非法（应为 HH:mm）' };
  if (to === null) return { ok: false, error: 'quiet.to 格式非法（应为 HH:mm）' };
  if (q.mode !== 'defer' && q.mode !== 'skip') {
    return { ok: false, error: 'quiet.mode 只能是 defer 或 skip' };
  }
  if (from === to) {
    // 空区间：既不报错也不静默。这里选择**接受但提示**，
    // 因为用户可能正在编辑半途（先改 from 再改 to）。
    return { ok: true, value: { enabled: q.enabled, from, to, mode: q.mode }, warning: '起止时间相同，该时段不会生效' };
  }
  return { ok: true, value: { enabled: q.enabled, from, to, mode: q.mode } };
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
 * @param {{check:Function, timer:{timeout?:Function,setTimeout?:Function,
 *          interval?:Function,setInterval?:Function,clearInterval?:Function},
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

  // [v0.4.0] 兼容两种计时器 API：
  //   · cordis 风格  timer.timeout(fn, ms) / timer.interval(fn, ms) → **返回 dispose 函数**
  //   · 原生风格     timer.setTimeout / setInterval                  → 返回 handle 数字
  // 历史实现只认 setInterval 并把返回值当 handle 传给 clearInterval，
  // 在 cordis 下 handle 其实是函数 → 旧 interval 从未被真正清掉（泄漏）。
  // 这里用 schedule/cancel 两个适配位统一处理，两种风格都能正确清理。
  const schedule = (fn, ms) => {
    if (typeof timer?.interval === 'function') return { kind: 'dispose', h: timer.interval(fn, ms) };
    return { kind: 'native', h: timer.setInterval(fn, ms) };
  };
  const cancel = (tok) => {
    if (!tok) return;
    if (tok.kind === 'dispose') { try { tok.h?.(); } catch { /* 已释放 */ } return; }
    timer?.clearInterval?.(tok.h);
  };
  const scheduleOnce = (fn, ms) => {
    if (typeof timer?.timeout === 'function') return timer.timeout(fn, ms);
    return timer?.setTimeout?.(fn, ms);
  };

  function start() {
    if (started) return false;
    started = true;
    for (const d of delays) scheduleOnce(() => { void check(); }, d);
    interval = schedule(() => { void check(); }, currentMs);
    logger?.info?.('[boot-wake] 插件已加载');
    return true;
  }

  function setHeartbeat(ms) {
    currentMs = ms;
    if (interval != null) {
      cancel(interval);
      interval = schedule(() => { void check(); }, ms);
    }
    return currentMs;
  }

  function stop() {
    cancel(interval);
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
 * [v0.4.0] 每条 item 支持 `deferred: true`：
 *   - 发送前自动加 `⏳【免打扰顺延】` 前缀（幂等，已带则不重复加）
 *   - 结果里带上 `deferred` 标记，供历史记录区分
 *
 * @returns {{sent:Array, errors:Array, marks:object}}
 */
export async function executePlan({ plan, marks, myPid, today, send }) {
  const nextMarks = { ...(marks ?? {}) };
  const sent = [];
  const errors = [];

  for (const item of plan) {
    // [v0.4.0] 顺延补发：消息加前缀标记来源（幂等）
    const text = item.deferred === true ? withDeferredMark(item.message) : item.message;
    const r = await send(item.target.sessionId, text);
    const m = { ...(nextMarks[item.key] ?? {}) };
    if (r && r.ok) {
      if (item.kind === 'reboot') {
        m.bootPid = myPid;
        // [2026-09-20] 记录时间，供冷却判断。
        // 注意：executePlan 没有 at 参数，用 plan 条目自带的 at（planWakes 会填），
        // 没有就取当前时间。
        m.lastRebootAt = (item && item.at) ? new Date(item.at).toISOString() : new Date().toISOString();
        // [修复 2026-09-19] 重启当天不再补发 dailyMessage
        // 原因：reboot 分支原本只写 bootPid，下次心跳 isReboot 变 false
        //       就落进 daily 分支 → 45 秒后重复打扰（"为什么有两次唤醒"的根因之一）
        // 语义：重启唤醒已经完成了当天的"叫醒"职责，签到无需再发
        m.dailyDay = today;
      } else {
        m.dailyDay = today;
      }
      nextMarks[item.key] = m;
      // [v0.3.0] 附带 name，供历史记录展示可读名称（新增字段，不影响既有消费者）
      // [v0.4.0] 附带 deferred，供历史记录区分"顺延补发"与"即时唤醒"
      sent.push({
        target: item.key,
        name: item.target?.name ?? '',
        kind: item.kind,
        ...(item.deferred === true ? { deferred: true } : {}),
      });
    } else {
      errors.push({
        target: item.key,
        name: item.target?.name ?? '',
        kind: item.kind,
        error: r?.error ?? 'unknown',
        ...(item.deferred === true ? { deferred: true } : {}),
      });
    }
  }

  return { sent, errors, marks: nextMarks };
}

// ---------------------------------------------------------------------------
// 唤醒历史（v0.3.0）
// ---------------------------------------------------------------------------

/**
 * 构造一条历史记录。
 *
 * [v0.4.0] 新增可选 `deferred` 字段（顺延补发标记）。
 *   ★ 它**不写入**历史条目对象本身，除非为 true —— 保持 v0.3.0 的磁盘格式
 *     对未使用免打扰的用户完全不变。
 *
 * @param {{target?:string, name?:string, kind?:string, ok?:boolean,
 *          error?:string|null, at?:Date|string, deferred?:boolean}} p
 * @returns {{at:string, target:string, name:string, kind:string, ok:boolean, error:string|null}}
 */
export function makeHistoryEntry({ target, name, kind, ok, error, at, deferred } = {}) {
  const ts = at instanceof Date ? at.toISOString() : (typeof at === 'string' && at ? at : new Date().toISOString());
  return {
    at: ts,
    target: String(target ?? ''),
    name: String(name ?? ''),
    kind: kind === 'daily' ? 'daily' : 'reboot',
    ok: ok === true,
    error: ok === true ? null : (error ? String(error) : 'unknown'),
    ...(deferred === true ? { deferred: true } : {}),
  };
}

/**
 * 追加一条历史到环形缓冲，**返回新数组**（不修改入参），
 * 超出 `limit` 时保留**最新**的 limit 条。
 *
 * 容错：非数组输入视为空数组；limit 非法时回退到 HISTORY_LIMIT。
 *
 * @returns {Array<object>}
 */
export function appendHistory(history, entry, limit = HISTORY_LIMIT) {
  const list = Array.isArray(history) ? history : [];
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : HISTORY_LIMIT;
  const next = [...list, entry];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * 归一化从磁盘读到的历史：过滤掉畸形项，只保留最近 limit 条。
 * 用于 history.json 被手工改坏 / 版本升级时的容错。
 *
 * [v0.4.0] 透传 `deferred` 标记（仅 true 时保留）。历史里必须能看到
 * "这条是免打扰顺延补发的"，否则用户无法理解为什么消息带 ⏳ 前缀。
 *
 * @returns {Array<object>}
 */
export function normalizeHistory(history, limit = HISTORY_LIMIT) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : HISTORY_LIMIT;
  const list = Array.isArray(history) ? history : [];
  const clean = list
    .filter((e) => e && typeof e === 'object' && typeof e.at === 'string')
    .map((e) => ({
      at: e.at,
      target: String(e.target ?? ''),
      name: String(e.name ?? ''),
      kind: e.kind === 'daily' ? 'daily' : 'reboot',
      ok: e.ok === true,
      error: e.ok === true ? null : (e.error ? String(e.error) : 'unknown'),
      ...(e.deferred === true ? { deferred: true } : {}),
    }));
  return clean.length > cap ? clean.slice(clean.length - cap) : clean;
}

/**
 * 创建历史读写器：读 → 归一化 → 追加 → 截断 → 写。
 *
 * 读失败（文件不存在 / JSON 损坏）一律降级为空历史，绝不阻塞唤醒主流程。
 *
 * @param {{readJson:Function, writeJson:Function, limit?:number}} opts
 */
export function createHistoryStore({ readJson, writeJson, limit = HISTORY_LIMIT }) {
  /**
   * 读取历史（已归一化、已按 limit 截断）。
   * @returns {Promise<Array<object>>}
   */
  async function load(file) {
    const raw = await readJson(file, []);
    return normalizeHistory(raw, limit);
  }

  /**
   * 追加一条并落盘。
   * @returns {Promise<{history:Array<object>, entry:object}>}
   */
  async function record(file, entry) {
    // [健壮性修复 2026-09-19] 补全 at 字段。
    //
    // 背景：normalizeHistory 会丢弃「没有 at 字符串」的条目 —— 这是有意的
    // （防止畸形数据污染历史）。但如果调用方直接传了不带 at 的 entry，
    // record 会把它原样写盘，下次 load 时被静默丢弃 → 表现为"写进去读不出来"。
    //
    // 因此这里统一走 makeHistoryEntry 补全字段，保证写入的都是规范条目。
    const normalized = makeHistoryEntry(entry);
    const history = await load(file);
    const next = appendHistory(history, normalized, limit);
    await writeJson(file, next);
    return { history: next, entry: normalized };
  }

  /**
   * 把 `executePlan` 的 sent / errors 批量落盘（每次 check 只写一次文件）。
   *
   * @param {{sent:Array, errors:Array, at?:Date}} result
   * @returns {Promise<{history:Array<object>, added:number}>}
   */
  async function recordPlan(file, { sent = [], errors = [], at } = {}) {
    if (sent.length === 0 && errors.length === 0) {
      const history = await load(file);
      return { history, added: 0 };
    }
    let history = await load(file);
    const when = at instanceof Date ? at : new Date();
    for (const s of sent) {
      history = appendHistory(
        history,
        // [v0.4.0] 透传 deferred，历史里能看出这是顺延补发的
        makeHistoryEntry({ target: s.target, name: s.name, kind: s.kind, ok: true, at: when, deferred: s.deferred }),
        limit,
      );
    }
    for (const e of errors) {
      history = appendHistory(
        history,
        makeHistoryEntry({ target: e.target, name: e.name, kind: e.kind, ok: false, error: e.error, at: when, deferred: e.deferred }),
        limit,
      );
    }
    await writeJson(file, history);
    return { history, added: sent.length + errors.length };
  }

  return { load, record, recordPlan, limit };
}
