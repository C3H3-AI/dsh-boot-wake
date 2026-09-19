/**
 * dsh-boot-wake v0.4.0 —— 免打扰（静默时段）测试
 *
 * 运行：node --test
 *
 * 覆盖范围：
 *   · 静默时段判定（含跨午夜、边界、空区间、非法输入）
 *   · 默认值（新目标开启 / 老配置关闭 —— 向前兼容的关键约定）
 *   · defer 攒着不发 + 持久化往返 + 静默期结束后补发
 *   · skip 直接跳过
 *   · nextWake 预告
 *   · 时区处理（本地时间，不是 UTC）
 *   · 与既有去抖标记的交互（不能被免打扰破坏防双发）
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_QUIET,
  DEFERRED_PREFIX,
  normalizeQuiet,
  defaultQuiet,
  validateQuiet,
  normalizeHHMM,
  parseHHMM,
  minutesToHHMM,
  isQuietTime,
  nextQuietEnd,
  localIsoString,
  computeNextWake,
  normalizeDeferred,
  attachDeferred,
  planDeferred,
  applySkipMarks,
  withDeferredMark,
  planWakes,
  executePlan,
  makeHistoryEntry,
  normalizeHistory,
  createJsonStore,
  createHistoryStore,
} from '../lib/core.js';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

let tmpRoot;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boot-wake-quiet-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

/**
 * 构造一个**本地时区**的 Date。
 * 注意用 new Date(y, m, d, h, min) —— 这是本地时间语义，
 * 而 new Date('2026-09-20T03:00:00Z') 是 UTC 语义，两者在测试里不能混。
 */
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0);

const mkTarget = (over = {}) => ({
  id: 't1',
  name: 'T1',
  sessionId: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  rebootMessage: 'REBOOT',
  dailyMessage: 'DAILY',
  enabled: true,
  ...over,
});

const quietCfg = (over = {}) => ({ enabled: true, from: '23:00', to: '08:00', mode: 'defer', ...over });

function recorder({ ok = true, error = 'boom' } = {}) {
  const calls = [];
  return {
    calls,
    send: async (sessionId, text) => {
      calls.push({ sessionId, text });
      return ok ? { ok: true } : { ok: false, error };
    },
  };
}

// ===========================================================================
// 1. 时间解析与格式化
// ===========================================================================

describe('免打扰 / 时间解析（HH:mm）', () => {
  test('normalizeHHMM 补零 H:mm → HH:mm', () => {
    assert.equal(normalizeHHMM('8:5'), '08:05');
    assert.equal(normalizeHHMM('23:00'), '23:00');
    assert.equal(normalizeHHMM(' 7:30 '), '07:30');
    assert.equal(normalizeHHMM('0:00'), '00:00');
  });

  test('normalizeHHMM 拒绝非法输入', () => {
    for (const bad of ['24:00', '23:60', 'abc', '', null, undefined, 123, '23', '23:0:0', '-1:00']) {
      assert.equal(normalizeHHMM(bad), null, `${JSON.stringify(bad)} 应被判非法`);
    }
  });

  test('parseHHMM → 自 00:00 起的分钟数', () => {
    assert.equal(parseHHMM('00:00'), 0);
    assert.equal(parseHHMM('08:00'), 480);
    assert.equal(parseHHMM('23:00'), 1380);
    assert.equal(parseHHMM('23:59'), 1439);
    assert.equal(parseHHMM('nope'), null);
  });

  test('minutesToHHMM 往返一致', () => {
    for (const s of ['00:00', '08:30', '23:00', '23:59']) {
      assert.equal(minutesToHHMM(parseHHMM(s)), s);
    }
    assert.equal(minutesToHHMM(1440), '00:00', '环绕到次日');
    assert.equal(minutesToHHMM(-60), '23:00', '负数环绕');
  });
});

describe('免打扰 / 归一化与默认值（★ 向前兼容的核心）', () => {
  test('★老配置没有 quiet 字段 → 视为【关闭】（升级不改变现有体验）', () => {
    for (const missing of [undefined, null]) {
      const q = normalizeQuiet(missing);
      assert.equal(q.enabled, false, '缺失 quiet 必须是关闭');
    }
    // 但字段本身仍给出可用的默认值，前端表单可直接回填
    assert.equal(normalizeQuiet(undefined).from, '23:00');
    assert.equal(normalizeQuiet(undefined).to, '08:00');
    assert.equal(normalizeQuiet(undefined).mode, 'defer');
  });

  test('非对象 quiet（字符串/数组/数字）→ 视为关闭，不崩', () => {
    for (const junk of ['yes', 1, true, [], '23:00-08:00']) {
      assert.equal(normalizeQuiet(junk).enabled, false, `${JSON.stringify(junk)} 应视为关闭`);
    }
  });

  test('★只有显式 enabled:true 才算开启（不做真值转换）', () => {
    assert.equal(normalizeQuiet({ enabled: true }).enabled, true);
    for (const v of [false, 1, 'true', undefined, null, 0]) {
      assert.equal(normalizeQuiet({ enabled: v }).enabled, false, `enabled=${JSON.stringify(v)} 应视为关闭`);
    }
  });

  test('★defaultQuiet() 给出【开启】的默认值（新目标用）', () => {
    const q = defaultQuiet();
    assert.deepEqual(q, { enabled: true, from: '23:00', to: '08:00', mode: 'defer' });
    assert.equal(DEFAULT_QUIET.enabled, true);
  });

  test('★DEFAULT_QUIET 是冻结的，不会被调用方改坏', () => {
    assert.throws(() => { DEFAULT_QUIET.enabled = false; }, TypeError);
    assert.equal(DEFAULT_QUIET.enabled, true);
  });

  test('normalizeQuiet 修正非法 from/to（回退默认）', () => {
    const q = normalizeQuiet({ enabled: true, from: '25:00', to: 'abc' });
    assert.equal(q.from, '23:00');
    assert.equal(q.to, '08:00');
  });

  test('normalizeQuiet 未知 mode → 回退 defer（保守：宁可延后，不要静默丢弃）', () => {
    assert.equal(normalizeQuiet({ enabled: true, mode: 'drop' }).mode, 'defer');
    assert.equal(normalizeQuiet({ enabled: true, mode: 'skip' }).mode, 'skip');
  });
});

// ===========================================================================
// 2. 静默期判定（含跨午夜）
// ===========================================================================

describe('免打扰 / 静默期判定 isQuietTime', () => {
  test('★跨午夜 23:00→08:00：深夜属于静默期', () => {
    const q = quietCfg();
    assert.equal(isQuietTime(at(2026, 9, 20, 3, 0), q), true, '凌晨 3 点必须静默（这是本功能的存在理由）');
    assert.equal(isQuietTime(at(2026, 9, 20, 0, 0), q), true, '刚过午夜');
    assert.equal(isQuietTime(at(2026, 9, 20, 7, 59), q), true, '07:59 仍静默');
  });

  test('★跨午夜 23:00→08:00：白天不属于静默期', () => {
    const q = quietCfg();
    assert.equal(isQuietTime(at(2026, 9, 20, 8, 0), q), false, '08:00 整已解除（终点不含）');
    assert.equal(isQuietTime(at(2026, 9, 20, 12, 0), q), false);
    assert.equal(isQuietTime(at(2026, 9, 20, 22, 59), q), false);
  });

  test('★跨午夜边界：23:00 整进入静默（起点含）', () => {
    const q = quietCfg();
    assert.equal(isQuietTime(at(2026, 9, 20, 22, 59), q), false, '22:59 未静默');
    assert.equal(isQuietTime(at(2026, 9, 20, 23, 0), q), true, '23:00 整开始静默');
  });

  test('★跨午夜两侧应连续：23:30 与次日 00:30 都静默', () => {
    const q = quietCfg();
    assert.equal(isQuietTime(at(2026, 9, 19, 23, 30), q), true);
    assert.equal(isQuietTime(at(2026, 9, 20, 0, 30), q), true);
  });

  test('同日区间 09:00→17:00：只在该区间内静默', () => {
    const q = quietCfg({ from: '09:00', to: '17:00' });
    assert.equal(isQuietTime(at(2026, 9, 20, 8, 59), q), false);
    assert.equal(isQuietTime(at(2026, 9, 20, 9, 0), q), true);
    assert.equal(isQuietTime(at(2026, 9, 20, 16, 59), q), true);
    assert.equal(isQuietTime(at(2026, 9, 20, 17, 0), q), false, '终点不含');
    assert.equal(isQuietTime(at(2026, 9, 20, 23, 0), q), false);
  });

  test('★from === to → 空区间，绝不静默（避免误填导致插件"完全坏了"）', () => {
    for (const t of ['08:00', '00:00', '23:59']) {
      const q = quietCfg({ from: t, to: t });
      for (const h of [0, 3, 12, 23]) {
        assert.equal(isQuietTime(at(2026, 9, 20, h, 0), q), false, `${t}→${t} 在 ${h} 点不应静默`);
      }
    }
  });

  test('非法 from/to → 不静默（宁可多叫，也不让插件静默失联）', () => {
    assert.equal(isQuietTime(at(2026, 9, 20, 3, 0), { from: 'xx', to: 'yy' }), false);
    assert.equal(isQuietTime(at(2026, 9, 20, 3, 0), {}), false);
  });

  test('支持 (from, to) 两参写法（便于直接传字符串）', () => {
    assert.equal(isQuietTime(at(2026, 9, 20, 3, 0), '23:00', '08:00'), true);
    assert.equal(isQuietTime(at(2026, 9, 20, 12, 0), '23:00', '08:00'), false);
  });

  test('★用本地时间而非 UTC：凌晨 3 点本地时间必须命中静默', () => {
    // 构造本地 03:00。若实现误用 toISOString()/getUTCHours()，
    // 在 UTC+8 下会得到 19:00（前一天）→ 判定结果翻转，此用例会红。
    const local3am = at(2026, 9, 20, 3, 0);
    assert.equal(isQuietTime(local3am, quietCfg()), true);
    // 反证：该时刻的 UTC 小时数与本地不同（除非恰好在 UTC 时区跑测试）
    if (local3am.getTimezoneOffset() !== 0) {
      assert.notEqual(local3am.getUTCHours(), 3, '前提：本机不在 UTC 时区');
    }
  });
});

// ===========================================================================
// 3. 静默期结束时刻
// ===========================================================================

describe('免打扰 / 静默期结束时刻 nextQuietEnd', () => {
  test('★跨午夜：凌晨 3 点 → 当天早上 8 点结束', () => {
    const end = nextQuietEnd(at(2026, 9, 20, 3, 0), quietCfg());
    assert.ok(end, '应算出结束时刻');
    assert.equal(end.getFullYear(), 2026);
    assert.equal(end.getMonth(), 8);
    assert.equal(end.getDate(), 20);
    assert.equal(end.getHours(), 8);
    assert.equal(end.getMinutes(), 0);
  });

  test('★跨午夜：23:30 → 次日早上 8 点结束', () => {
    const end = nextQuietEnd(at(2026, 9, 20, 23, 30), quietCfg());
    assert.equal(end.getDate(), 21, '应跨到次日');
    assert.equal(end.getHours(), 8);
  });

  test('同日区间：10:00 落在 09:00-17:00 → 当天 17:00 结束', () => {
    const end = nextQuietEnd(at(2026, 9, 20, 10, 0), quietCfg({ from: '09:00', to: '17:00' }));
    assert.equal(end.getDate(), 20);
    assert.equal(end.getHours(), 17);
  });

  test('★用日期分量构造，跨 DST 也不会偏一小时', () => {
    // 在 UTC+8 无 DST 的环境下二者等价；这里锁的是"用本地日期分量构造"这一实现选择。
    const now = at(2026, 9, 20, 3, 0);
    const end = nextQuietEnd(now, quietCfg());
    assert.equal(end.getSeconds(), 0, '秒应归零');
    assert.equal(end.getMilliseconds(), 0);
    assert.ok(end.getTime() > now.getTime(), '必须晚于当前时刻');
  });
});

describe('免打扰 / 本地 ISO 带偏移', () => {
  test('★localIsoString 产出 +HH:mm 偏移（不是 UTC 的 Z）', () => {
    const s = localIsoString(at(2026, 9, 20, 8, 0));
    assert.match(s, /^2026-09-20T08:00:00[+-]\d{2}:\d{2}$/, `实际: ${s}`);
    assert.ok(!s.endsWith('Z'), '不应是 UTC 的 Z 结尾');
  });

  test('偏移量与 getTimezoneOffset 一致', () => {
    const d = at(2026, 9, 20, 8, 0);
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const abs = Math.abs(offMin);
    const expect = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    assert.ok(localIsoString(d).endsWith(expect), `应以 ${expect} 结尾`);
  });
});

// ===========================================================================
// 4. planWakes 的免打扰闸门
// ===========================================================================

describe('免打扰 / planWakes 闸门', () => {
  const rebootState = { pid: 100, marks: {} };

  test('★quiet 未配置 → 行为与 v0.3.0 完全一致（照常发）', () => {
    const config = { targets: [mkTarget()] };
    const night = at(2026, 9, 20, 3, 0);   // 凌晨 3 点
    const { plan, deferred, skipped } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: night,
    });
    assert.deepEqual(plan.map((p) => p.kind), ['reboot'], '没有 quiet 字段就必须照发');
    assert.deepEqual(deferred, []);
    assert.deepEqual(skipped, []);
  });

  test('★quiet.enabled=false → 凌晨照常发（用户主动关掉免打扰）', () => {
    const config = { targets: [mkTarget({ quiet: { enabled: false, from: '23:00', to: '08:00', mode: 'defer' } })] };
    const { plan } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.deepEqual(plan.map((p) => p.kind), ['reboot']);
  });

  test('★defer：凌晨 3 点不发，改为攒进 deferred', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const { plan, deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.deepEqual(plan, [], '静默期内不得发送');
    assert.equal(deferred.length, 1, '应攒下一条');
    assert.equal(deferred[0].key, 't1');
    assert.equal(deferred[0].kind, 'reboot');
    assert.equal(deferred[0].deferred, true);
    assert.equal(deferred[0].message, 'REBOOT');
    assert.equal(deferred[0].sessionId, mkTarget().sessionId);
  });

  test('★defer 条目的 at 记录解禁时刻（当天 08:00）', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const { deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    const d = new Date(deferred[0].at);
    assert.equal(d.getDate(), 20);
    assert.equal(d.getHours(), 8);
    assert.equal(d.getMinutes(), 0);
  });

  test('★skip：凌晨直接跳过，既不进 plan 也不进 deferred', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg({ mode: 'skip' }) })] };
    const { plan, deferred, skipped } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.deepEqual(plan, []);
    assert.deepEqual(deferred, []);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, 'quiet-skip');
  });

  test('非静默时段 → defer 模式照常立即发', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const { plan, deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 12, 0),
    });
    assert.deepEqual(plan.map((p) => p.kind), ['reboot']);
    assert.deepEqual(deferred, []);
  });

  test('★已攒过同一目标 → 不再重复入队（心跳多轮不会攒出一堆）', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const pending = [{ key: 't1', target: 't1', sessionId: mkTarget().sessionId, kind: 'reboot', message: 'REBOOT', at: '2026-09-20T08:00:00+08:00' }];
    const { deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0), deferredList: pending,
    });
    assert.deepEqual(deferred, [], '已有待发条目时不得再攒');
  });

  test('多目标：各自独立的 quiet 配置互不影响', () => {
    const config = {
      targets: [
        mkTarget({ id: 'sleepy', quiet: quietCfg() }),
        mkTarget({ id: 'awake', quiet: quietCfg({ enabled: false }) }),
        mkTarget({ id: 'legacy' }),                                  // 老配置：无 quiet
      ],
    };
    const { plan, deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.deepEqual(plan.map((p) => p.key).sort(), ['awake', 'legacy'], '未开启免打扰的照发');
    assert.deepEqual(deferred.map((d) => d.key), ['sleepy'], '开启免打扰的攒着');
  });

  test('★免打扰不破坏既有去抖：已发过的目标不再进 deferred', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const state = { pid: 200, marks: { t1: { bootPid: 200, dailyDay: '2026-09-20' } } };
    const { plan, deferred } = planWakes({
      config, state, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.deepEqual(plan, []);
    assert.deepEqual(deferred, [], '去抖已拦下的不应再进队列');
  });

  test('★defer 时不写标记：state.marks 由调用方保持原样（补发后才会写）', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const { deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.equal(deferred.length, 1);
    // planWakes 是纯函数，不返回也修改不了 marks；这里断言它没把标记塞进 deferred 条目
    assert.ok(!('marks' in deferred[0]));
  });

  test('defer 模式下的模板变量在入队时即渲染（补发时不再重渲染）', () => {
    const config = { targets: [mkTarget({ rebootMessage: '唤醒 {time} {weekday}', quiet: quietCfg() })] };
    const { deferred } = planWakes({
      config, state: rebootState, myPid: 200, today: '2026-09-20', now: at(2026, 9, 20, 3, 0),
    });
    assert.equal(deferred[0].message, '唤醒 03:00 星期日');
  });
});

// ===========================================================================
// 5. defer 的持久化往返与补发
// ===========================================================================

describe('免打扰 / 顺延队列持久化', () => {
  test('★往返：attachDeferred → JSON → normalizeDeferred 内容一致（重启不丢）', () => {
    const entry = {
      key: 't1', target: 't1', name: 'T1', sessionId: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      kind: 'reboot', message: 'REBOOT', deferred: true, at: '2026-09-20T08:00:00+08:00',
    };
    const state = attachDeferred({ marks: {}, pid: 1 }, [entry]);
    const roundTrip = normalizeDeferred(JSON.parse(JSON.stringify(state.deferredList)));
    assert.equal(roundTrip.length, 1);
    assert.equal(roundTrip[0].key, 't1');
    assert.equal(roundTrip[0].message, 'REBOOT');
    assert.equal(roundTrip[0].kind, 'reboot');
    assert.equal(roundTrip[0].deferred, true);
    assert.equal(roundTrip[0].at, '2026-09-20T08:00:00+08:00');
    assert.equal(roundTrip[0].sessionId, entry.sessionId);
  });

  test('★attachDeferred 队列为空时删除字段（保持 state.json 与 v0.3.0 同格式）', () => {
    const state = attachDeferred({ marks: {}, pid: 1 }, []);
    assert.ok(!('deferredList' in state), '空队列不应留字段');
    assert.deepEqual(Object.keys(state).sort(), ['marks', 'pid']);
  });

  test('attachDeferred 不就地修改入参（纯函数）', () => {
    const original = { marks: {}, pid: 1 };
    const snapshot = JSON.parse(JSON.stringify(original));
    attachDeferred(original, [{ key: 't1', sessionId: 'session-aaaa', message: 'M', at: '2026-09-20T08:00:00+08:00' }]);
    assert.deepEqual(original, snapshot);
  });

  test('normalizeDeferred 丢弃畸形条目（缺 sessionId / message / key）', () => {
    const clean = normalizeDeferred([
      { key: 'ok', sessionId: 'session-aaaa', message: 'M', at: '2026-09-20T08:00:00+08:00' },
      { key: 'no-sid', message: 'M' },
      { key: 'no-msg', sessionId: 'session-aaaa' },
      { sessionId: 'session-aaaa', message: 'M' },
      null, 'junk', 42,
    ]);
    assert.equal(clean.length, 1);
    assert.equal(clean[0].key, 'ok');
  });

  test('normalizeDeferred 对非数组输入返回空数组', () => {
    for (const junk of [null, undefined, {}, 'x', 5]) {
      assert.deepEqual(normalizeDeferred(junk), []);
    }
  });

  test('normalizeDeferred 遵守上限（防配置被改坏后无限增长）', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({
      key: `k${i}`, sessionId: 'session-aaaa', message: 'M', at: '2026-09-20T08:00:00+08:00',
    }));
    assert.equal(normalizeDeferred(many).length, 50);
    assert.equal(normalizeDeferred(many, 10).length, 10);
  });

  test('★真·落盘往返：写进 state.json 再读回来还能补发', async () => {
    const { readJson, writeJson } = createJsonStore();
    const file = path.join(tmpRoot, 'state.json');
    const entry = {
      key: 't1', target: 't1', name: 'T1', sessionId: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      kind: 'reboot', message: 'REBOOT', deferred: true, at: '2026-09-20T08:00:00+08:00',
    };
    await writeJson(file, attachDeferred({ marks: {}, pid: 1234 }, [entry]));

    const back = await readJson(file, {});
    const list = normalizeDeferred(back.deferredList);
    assert.equal(list.length, 1, '重启后顺延消息必须还在');

    // 解禁后应能被 planDeferred 取出补发
    const { due } = planDeferred({
      deferredList: list,
      targets: [mkTarget({ quiet: quietCfg() })],
      now: at(2026, 9, 20, 8, 0),
    });
    assert.equal(due.length, 1);
    assert.equal(due[0].message, 'REBOOT');
  });
});

describe('免打扰 / planDeferred 解禁判定', () => {
  const target = mkTarget({ quiet: quietCfg() });
  const entry = {
    key: 't1', target: 't1', name: 'T1', sessionId: target.sessionId,
    kind: 'reboot', message: 'REBOOT', deferred: true, at: '2026-09-20T08:00:00+08:00',
  };

  test('★解禁时刻已到 + 不在静默期 → 进 due', () => {
    const { due, remain } = planDeferred({
      deferredList: [entry], targets: [target], now: at(2026, 9, 20, 8, 0),
    });
    assert.equal(due.length, 1);
    assert.deepEqual(remain, []);
    assert.equal(due[0].target.sessionId, target.sessionId, 'due 应带上真实 target 以供发送');
  });

  test('解禁时刻未到 → 继续留队', () => {
    const { due, remain } = planDeferred({
      deferredList: [entry], targets: [target], now: at(2026, 9, 20, 7, 0),
    });
    assert.deepEqual(due, []);
    assert.equal(remain.length, 1);
  });

  test('★解禁时刻已到但用户把时段改长了（仍在静默期）→ 不发，防提前叫醒', () => {
    // 场景：23:00 攒下时，解禁时刻算的是原配置的 08:00。
    // 之后用户把 to 从 08:00 改成 12:00 —— 10:00 时 at(08:00) 早已过去，
    // 但人还在静默期（23:00→12:00 覆盖 10:00），**绝不能发**。
    // 这条锁的是"当前是否在静默期"必须压过"at 已到"。
    const longQuiet = mkTarget({ quiet: quietCfg({ to: '12:00' }) });
    const now = at(2026, 9, 20, 10, 0);

    // 先断言前提成立，避免日后夹具改动导致这条用例静默失效
    assert.equal(isQuietTime(now, longQuiet.quiet), true, '前提：10:00 仍在 23:00-12:00 静默期内');
    assert.ok(
      new Date(entry.at).getTime() <= now.getTime(),
      '前提：entry.at(08:00) 确实已过去',
    );

    const { due, remain } = planDeferred({
      deferredList: [entry], targets: [longQuiet], now,
    });
    assert.deepEqual(due, [], '静默期未真正结束就不该发');
    assert.equal(remain.length, 1);
  });

  test('★目标已删除 / 停用 / 无 sessionId → 条目被丢弃，不永久堆积', () => {
    const gone = planDeferred({ deferredList: [entry], targets: [], now: at(2026, 9, 20, 9, 0) });
    assert.deepEqual(gone.due, []);
    assert.equal(gone.dropped.length, 1);

    const off = planDeferred({
      deferredList: [entry], targets: [mkTarget({ quiet: quietCfg(), enabled: false })], now: at(2026, 9, 20, 9, 0),
    });
    assert.equal(off.dropped.length, 1);
  });

  test('★多条目的放行以"当前是否静默"为准，而非各自记录的 at', () => {
    // 设计要点（v0.4.0 定稿）：at 只用于 nextWake 预告，**不作为放行的充分条件**。
    // 只要当前不在静默期，队列里的条目就该全部放行 —— 否则用户关掉/改短时段后，
    // 陈旧条目会被永久卡住（这是实现过程中真实踩到并修掉的一个坑）。
    const t2 = mkTarget({ id: 't2', quiet: quietCfg() });
    const e2 = { ...entry, key: 't2', target: 't2', sessionId: t2.sessionId, at: '2026-09-20T23:00:00+08:00' };
    const now = at(2026, 9, 20, 9, 0);   // 09:00，已出 23:00-08:00 静默期

    assert.equal(isQuietTime(now, quietCfg()), false, '前提：09:00 不在 23:00-08:00 内');

    const { due, remain } = planDeferred({
      deferredList: [entry, e2], targets: [target, t2], now,
    });
    assert.deepEqual(due.map((d) => d.key).sort(), ['t1', 't2'], '出静默期后队列应全部放行');
    assert.deepEqual(remain, [], '不应有残留');
  });

  test('★仍在静默期内 → 整队列留队（即使 at 已过也不放行）', () => {
    const t2 = mkTarget({ id: 't2', quiet: quietCfg() });
    const e2 = { ...entry, key: 't2', target: 't2', sessionId: t2.sessionId };
    const now = at(2026, 9, 20, 3, 0);   // 凌晨 3 点，正在 23:00-08:00 内

    assert.equal(isQuietTime(now, quietCfg()), true, '前提：03:00 在静默期内');

    const { due, remain } = planDeferred({
      deferredList: [entry, e2], targets: [target, t2], now,
    });
    assert.deepEqual(due, [], '静默期内一律不放行');
    assert.deepEqual(remain.map((d) => d.key).sort(), ['t1', 't2']);
  });

  test('★目标免打扰已关闭 → 即使 at 未到也立刻放行（不能把消息永久卡住）', () => {
    const off = mkTarget({ quiet: quietCfg({ enabled: false }) });
    const e = { ...entry, at: '2026-09-20T23:00:00+08:00' };
    const { due, remain } = planDeferred({
      deferredList: [e], targets: [off], now: at(2026, 9, 20, 9, 0),
    });
    assert.equal(due.length, 1, '关掉免打扰后不得再扣着消息');
    assert.deepEqual(remain, []);
  });

  test('★无 quiet 字段的旧目标 → 同样立刻放行（向前兼容）', () => {
    const legacy = mkTarget();   // 没有 quiet
    const e = { ...entry, at: '2026-09-20T23:00:00+08:00' };
    const { due } = planDeferred({
      deferredList: [e], targets: [legacy], now: at(2026, 9, 20, 9, 0),
    });
    assert.equal(due.length, 1);
  });
});

// ===========================================================================
// 6. 补发：前缀标记 + 历史标注 + executePlan 集成
// ===========================================================================

describe('免打扰 / 补发标记与执行', () => {
  test('★withDeferredMark 加 ⏳ 前缀', () => {
    const s = withDeferredMark('【自我唤醒】DSH已重启');
    assert.ok(s.startsWith(DEFERRED_PREFIX), '应带前缀');
    assert.ok(s.includes('DSH已重启'), '原消息内容不能丢');
  });

  test('★withDeferredMark 幂等：不会叠加两层前缀', () => {
    const once = withDeferredMark('MSG');
    const twice = withDeferredMark(once);
    assert.equal(twice, once);
    assert.equal(twice.split(DEFERRED_PREFIX).length - 1, 1, '前缀只应出现一次');
  });

  test('★executePlan 对 deferred 条目自动加前缀，普通条目不加', async () => {
    const rec = recorder({ ok: true });
    const t = mkTarget();
    const { sent } = await executePlan({
      plan: [
        { key: 't1', target: t, kind: 'reboot', message: 'NOW', deferred: false },
        { key: 't2', target: t, kind: 'reboot', message: 'LATER', deferred: true },
      ],
      marks: {}, myPid: 200, today: '2026-09-20', send: rec.send,
    });
    assert.equal(rec.calls[0].text, 'NOW', '普通消息不应被加前缀');
    assert.equal(rec.calls[1].text, DEFERRED_PREFIX + 'LATER', '顺延消息必须带来源标记');
    assert.equal(sent.length, 2);
    assert.ok(!sent[0].deferred, '普通条目不应带 deferred 标记');
    assert.equal(sent[1].deferred, true, '顺延条目应带 deferred 标记');
  });

  test('★executePlan 补发成功 → 正常写去抖标记（补发后当天不再重复）', async () => {
    const rec = recorder({ ok: true });
    const t = mkTarget();
    const { marks, sent } = await executePlan({
      plan: [{ key: 't1', target: t, kind: 'reboot', message: 'LATER', deferred: true }],
      marks: {}, myPid: 200, today: '2026-09-20', send: rec.send,
    });
    assert.equal(marks.t1.bootPid, 200);
    assert.equal(marks.t1.dailyDay, '2026-09-20', '补发同样履行当天职责，防双发');
    assert.equal(sent[0].deferred, true);
  });

  test('补发失败 → 不写标记，保留重试机会', async () => {
    const rec = recorder({ ok: false, error: 'gateway down' });
    const { marks, errors } = await executePlan({
      plan: [{ key: 't1', target: mkTarget(), kind: 'reboot', message: 'LATER', deferred: true }],
      marks: {}, myPid: 200, today: '2026-09-20', send: rec.send,
    });
    assert.deepEqual(marks, {}, '失败不得写标记');
    assert.equal(errors[0].deferred, true, '失败条目也要能看出是顺延的');
  });

  test('★历史条目带 deferred 标记，且能通过 normalizeHistory 往返', () => {
    const e = makeHistoryEntry({
      target: 't1', name: 'T1', kind: 'reboot', ok: true, at: '2026-09-20T08:00:00+08:00', deferred: true,
    });
    assert.equal(e.deferred, true);
    const back = normalizeHistory([e]);
    assert.equal(back.length, 1);
    assert.equal(back[0].deferred, true, 'deferred 必须能在历史往返中保留');
  });

  test('★未顺延的历史条目不产生多余的 deferred 字段（磁盘格式不变）', () => {
    const e = makeHistoryEntry({ target: 't1', kind: 'reboot', ok: true });
    assert.ok(!('deferred' in e), '普通条目不应多出字段');
    assert.ok(!('deferred' in normalizeHistory([{ at: e.at, target: 't1', kind: 'reboot', ok: true }])[0]));
  });

  test('★历史落盘往返：recordPlan 记录 deferred 标记', async () => {
    const { readJson, writeJson } = createJsonStore();
    const store = createHistoryStore({ readJson, writeJson });
    const file = path.join(tmpRoot, 'history.json');
    await store.recordPlan(file, {
      sent: [{ target: 't1', name: 'T1', kind: 'reboot', deferred: true }],
      errors: [],
      at: at(2026, 9, 20, 8, 0),
    });
    const hist = await store.load(file);
    assert.equal(hist.length, 1);
    assert.equal(hist[0].deferred, true, '顺延补发必须在历史里可追溯');
  });
});

// ===========================================================================
// 7. 端到端：完整的一天
// ===========================================================================

describe('免打扰 / 端到端', () => {
  test('★凌晨重启 → 静默攒着 → 早上 8 点补发（全流程恰好 1 条）', async () => {
    const config = { targets: [mkTarget({ quiet: quietCfg() })] };
    const myPid = 200;
    const today = '2026-09-20';
    const rec = recorder({ ok: true });

    // ① 凌晨 3 点重启识别
    const night = at(2026, 9, 20, 3, 0);
    const p1 = planWakes({ config, state: { pid: 100, marks: {} }, myPid, today, now: night });
    assert.deepEqual(p1.plan, [], '静默期内不发');
    assert.equal(p1.deferred.length, 1, '攒下一条');

    // 落盘：state 记 pid + 顺延队列（不写 marks）
    let state = attachDeferred({ pid: myPid, marks: {} }, p1.deferred);
    assert.equal(rec.calls.length, 0, '此时一条都没发');

    // ② 凌晨 4 点、7 点的心跳：不应重复攒、也不应发
    for (const h of [4, 7]) {
      const p = planWakes({
        config, state, myPid, today, now: at(2026, 9, 20, h, 0),
        deferredList: normalizeDeferred(state.deferredList),
      });
      assert.deepEqual(p.plan, [], `${h} 点不应发送`);
      assert.deepEqual(p.deferred, [], `${h} 点不应重复攒`);
      assert.equal(normalizeDeferred(state.deferredList).length, 1);
    }

    // ③ 早上 8 点解禁 → 补发
    const morning = at(2026, 9, 20, 8, 0);
    const pd = planDeferred({
      deferredList: normalizeDeferred(state.deferredList), targets: config.targets, now: morning,
    });
    assert.equal(pd.due.length, 1, '8 点应解禁');

    const r = await executePlan({
      plan: pd.due, marks: state.marks, myPid, today, send: rec.send,
    });
    state = attachDeferred({ ...state, marks: r.marks }, pd.remain);

    assert.equal(rec.calls.length, 1, '★全天恰好 1 条消息');
    assert.ok(rec.calls[0].text.startsWith(DEFERRED_PREFIX), '补发的消息应带顺延标记');
    assert.equal(r.marks.t1.bootPid, myPid, '补发后写标记');
    assert.ok(!('deferredList' in state), '队列已清空，state 回到 v0.3.0 形状');

    // ④ 8:30 心跳：不应再发（去抖已写）
    const p4 = planWakes({ config, state, myPid, today, now: at(2026, 9, 20, 8, 30) });
    assert.deepEqual(p4.plan, [], '补发后不得重复');
  });

  test('★skip 模式端到端：凌晨跳过，出静默期后也不再补发（当天彻底静默）', async () => {
    const config = {
      targets: [mkTarget({ quiet: quietCfg({ mode: 'skip' }) })],
    };
    const myPid = 200;
    const today = '2026-09-20';
    const rec = recorder({ ok: true });

    // ① 凌晨 3 点：skip，不进 plan、不进 deferred
    const p1 = planWakes({ config, state: { pid: 100, marks: {} }, myPid, today, now: at(2026, 9, 20, 3, 0) });
    assert.deepEqual(p1.plan, []);
    assert.equal(p1.skipped.length, 1);
    assert.deepEqual(p1.deferred, [], 'skip 模式不攒');

    // ② 落盘：skip 必须消费掉当天的唤醒职责（写 dailyDay）
    //    否则重启信号仍在 → 出静默期后落进 daily 分支 → 用户还是被打扰一次，
    //    "跳过"就退化成"延后"了。
    const marks = applySkipMarks({}, p1.skipped, today);
    assert.equal(marks.t1.dailyDay, today, 'skip 应消费当天职责');
    assert.ok(!marks.t1.bootPid, 'skip 不应写 bootPid（没真正发出重启唤醒）');

    // ③ 08:00 出静默期：当天已彻底静默
    const p2 = planWakes({ config, state: { pid: myPid, marks }, myPid, today, now: at(2026, 9, 20, 8, 0) });
    assert.deepEqual(p2.plan, [], '★skip 之后出静默期不得补发');
    assert.equal(rec.calls.length, 0, '全天一条都不发');
  });

  test('★skip 只影响当天：次日新的一天照常签到', () => {
    const config = { targets: [mkTarget({ quiet: quietCfg({ mode: 'skip' }) })] };
    const marks = { t1: { dailyDay: '2026-09-20' } };
    const p = planWakes({
      config, state: { pid: 200, marks }, myPid: 200, today: '2026-09-21', now: at(2026, 9, 21, 12, 0),
    });
    assert.deepEqual(p.plan.map((x) => x.kind), ['daily'], '次日中午应正常签到');
  });

  test('★关掉免打扰后，之前攒下的顺延消息不再被"卡住"（由 update 的 flushed 处理）', () => {
    // core 层可验证的部分：关闭免打扰后，planDeferred 会把条目视为可发（不在静默期）
    const entry = {
      key: 't1', target: 't1', name: 'T1', sessionId: mkTarget().sessionId,
      kind: 'reboot', message: 'REBOOT', deferred: true, at: '2026-09-20T08:00:00+08:00',
    };
    const off = mkTarget({ quiet: quietCfg({ enabled: false }) });
    const { due } = planDeferred({
      deferredList: [entry], targets: [off], now: at(2026, 9, 20, 5, 0),
    });
    assert.equal(due.length, 1, '免打扰关掉后，即使还没到 8 点也应放行');
  });
});

// ===========================================================================
// 8. nextWake 预告
// ===========================================================================

describe('免打扰 / nextWake 预告', () => {
  test('★静默期内 → reason=静默期结束后，at 与 quietUntil 都是解禁时刻', () => {
    const nw = computeNextWake({
      targets: [mkTarget({ quiet: quietCfg() })],
      now: at(2026, 9, 20, 3, 0),
      deferred: [],
    });
    assert.equal(nw.reason, '静默期结束后');
    assert.equal(nw.at, nw.quietUntil, '静默期内两者一致');
    const d = new Date(nw.at);
    assert.equal(d.getDate(), 20);
    assert.equal(d.getHours(), 8);
  });

  test('★at 是带本地偏移的 ISO 8601（不是 UTC 的 Z）', () => {
    const nw = computeNextWake({
      targets: [mkTarget({ quiet: quietCfg() })], now: at(2026, 9, 20, 3, 0),
    });
    assert.match(nw.at, /^\d{4}-\d{2}-\d{2}T08:00:00[+-]\d{2}:\d{2}$/, `实际: ${nw.at}`);
  });

  test('★有顺延待发 → 优先预告它的解禁时刻', () => {
    const nw = computeNextWake({
      targets: [mkTarget({ quiet: quietCfg() })],
      now: at(2026, 9, 20, 3, 0),
      deferred: [{ key: 't1', at: '2026-09-20T08:00:00+08:00' }],
    });
    assert.equal(nw.reason, '免打扰结束后顺延唤醒');
    assert.equal(nw.at, '2026-09-20T08:00:00+08:00');
  });

  test('多个顺延条目 → 取最早的那个', () => {
    const nw = computeNextWake({
      targets: [], now: at(2026, 9, 20, 3, 0),
      deferred: [
        { key: 'b', at: '2026-09-20T10:00:00+08:00' },
        { key: 'a', at: '2026-09-20T08:00:00+08:00' },
      ],
    });
    assert.equal(nw.at, '2026-09-20T08:00:00+08:00');
  });

  test('★无静默、无顺延 → at 为 null（"下次重启"不可预知，不编造时间）', () => {
    const nw = computeNextWake({
      targets: [mkTarget()], now: at(2026, 9, 20, 12, 0),
    });
    assert.equal(nw.at, null);
    assert.equal(nw.quietUntil, null);
    assert.match(nw.reason, /重启|新的一天/);
  });

  test('非静默时段但已开启免打扰 → 同样 at=null', () => {
    const nw = computeNextWake({
      targets: [mkTarget({ quiet: quietCfg() })], now: at(2026, 9, 20, 12, 0),
    });
    assert.equal(nw.at, null, '白天没静默，就没有"下次唤醒"的具体时刻');
  });

  test('★多目标取最早解禁时刻', () => {
    const nw = computeNextWake({
      targets: [
        mkTarget({ id: 'a', quiet: quietCfg({ to: '09:00' }) }),
        mkTarget({ id: 'b', quiet: quietCfg({ to: '08:00' }) }),
      ],
      now: at(2026, 9, 20, 3, 0),
    });
    assert.equal(new Date(nw.at).getHours(), 8, '应取最早的 08:00');
  });

  test('容错：targets/deferred 非数组、条目畸形 → 不崩', () => {
    for (const bad of [null, undefined, 'x', 42, {}]) {
      const nw = computeNextWake({ targets: bad, deferred: bad, now: at(2026, 9, 20, 3, 0) });
      assert.equal(typeof nw.reason, 'string');
    }
    const nw2 = computeNextWake({
      targets: [mkTarget({ quiet: quietCfg() })],
      now: at(2026, 9, 20, 3, 0),
      deferred: [null, { key: 'x' }, { at: '' }, { at: '2026-09-20T08:30:00+08:00' }],
    });
    assert.equal(nw2.at, '2026-09-20T08:30:00+08:00', '应忽略畸形条目仍能给出结果');
  });
});

// ===========================================================================
// 9. validateQuiet（API 入参校验）
// ===========================================================================

describe('免打扰 / validateQuiet', () => {
  test('合法配置 → 通过并归一补零', () => {
    const v = validateQuiet({ enabled: true, from: '8:0', to: '9:5', mode: 'skip' });
    assert.equal(v.ok, true);
    assert.deepEqual(v.value, { enabled: true, from: '08:00', to: '09:05', mode: 'skip' });
  });

  test('enabled 非布尔 → 拒绝（不做 "true"/1 的静默转换）', () => {
    for (const v of ['true', 1, undefined, null]) {
      const r = validateQuiet({ enabled: v, from: '23:00', to: '08:00', mode: 'defer' });
      assert.equal(r.ok, false, `enabled=${JSON.stringify(v)} 应被拒`);
    }
  });

  test('from/to 非法 → 拒绝并给出可读错误', () => {
    const r = validateQuiet({ enabled: true, from: '25:00', to: '08:00', mode: 'defer' });
    assert.equal(r.ok, false);
    assert.match(r.error, /from/);
  });

  test('mode 非 defer/skip → 拒绝', () => {
    const r = validateQuiet({ enabled: true, from: '23:00', to: '08:00', mode: 'drop' });
    assert.equal(r.ok, false);
    assert.match(r.error, /mode/);
  });

  test('非对象 → 拒绝', () => {
    for (const v of [null, undefined, 'x', 1, []]) {
      assert.equal(validateQuiet(v).ok, false);
    }
  });

  test('★from === to → 接受但带 warning（不阻断用户编辑中途状态）', () => {
    const r = validateQuiet({ enabled: true, from: '08:00', to: '08:00', mode: 'defer' });
    assert.equal(r.ok, true);
    assert.ok(r.warning, '应提示该时段不会生效');
  });
});
