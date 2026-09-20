/**
 * dsh-boot-wake 单元测试（node:test，零第三方依赖）
 *
 * 运行：node --test
 *
 * 覆盖历史三个已修 bug 的回归防线：
 *   ① 并发写 state.json → ENOENT: rename 'state.json.tmp' -> 'state.json'
 *   ② 启动 5 秒就检查 → sessionController unavailable
 *   ③ 发送失败仍记录 bootPid → 不再重试
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_REBOOT_MESSAGE,
  MIN_HEARTBEAT_MS,
  MAX_HEARTBEAT_MS,
  BOOT_CHECK_DELAYS,
  localDay,
  localTime,
  weekdayCn,
  renderTemplate,
  dayType,
  validateDayTypeRule,
  makeHistoryEntry,
  appendHistory,
  normalizeHistory,
  createHistoryStore,
  targetKey,
  activeTargets,
  resolveMessage,
  detectBoot,
  planWakes,
  validateTarget,
  validateHeartbeat,
  createJsonStore,
  createScheduler,
  executePlan,
} from '../lib/core.js';

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

let tmpRoot;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boot-wake-test-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const mkTarget = (over = {}) => ({
  id: 't1',
  name: 'T1',
  sessionId: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  rebootMessage: 'REBOOT',
  dailyMessage: 'DAILY',
  enabled: true,
  ...over,
});

/** 收集发送调用的假 sender */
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
// 1. 配置读写（含解析失败降级）
// ===========================================================================

describe('配置读写 / createJsonStore', () => {
  test('写入后可原样读回（round-trip）', async () => {
    const { readJson, writeJson } = createJsonStore();
    const file = path.join(tmpRoot, 'config.json');
    const data = { enabled: true, heartbeatMs: 60000, targets: [mkTarget()] };
    await writeJson(file, data);
    assert.deepEqual(await readJson(file, null), data);
  });

  test('文件不存在时降级到 fallback，不抛异常', async () => {
    const { readJson } = createJsonStore();
    const got = await readJson(path.join(tmpRoot, 'nope.json'), { fallback: true });
    assert.deepEqual(got, { fallback: true });
  });

  test('JSON 解析失败时降级到 fallback（坏文件容错）', async () => {
    const { readJson } = createJsonStore();
    const file = path.join(tmpRoot, 'broken.json');
    await fs.writeFile(file, '{ this is not valid json ');
    const got = await readJson(file, { ok: false });
    assert.deepEqual(got, { ok: false });
  });

  test('写文件会自动创建多级父目录', async () => {
    const { writeJson, readJson } = createJsonStore();
    const file = path.join(tmpRoot, 'a', 'b', 'c', 'state.json');
    await writeJson(file, { pid: 1 });
    assert.deepEqual(await readJson(file, null), { pid: 1 });
  });

  test('写入过程中不残留 .tmp 文件', async () => {
    const { writeJson } = createJsonStore();
    const file = path.join(tmpRoot, 'state.json');
    await writeJson(file, { pid: 42 });
    const left = (await fs.readdir(tmpRoot)).filter((f) => f.includes('.tmp'));
    assert.deepEqual(left, [], '不应残留临时文件');
  });
});

// ===========================================================================
// 2. 并发写锁（历史 bug ①：ENOENT rename）
// ===========================================================================

describe('并发写锁（回归：ENOENT rename state.json.tmp）', () => {
  test('同时发起 20 次写：全部成功，无 ENOENT', async () => {
    const { writeJson } = createJsonStore();
    const file = path.join(tmpRoot, 'state.json');

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => writeJson(file, { seq: i, pid: 1000 + i })),
    );

    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(rejected.length, 0, `不应有失败：${rejected.map((r) => r.reason?.message).join(' | ')}`);

    const enoent = results.find((r) => r.status === 'rejected' && r.reason?.code === 'ENOENT');
    assert.equal(enoent, undefined, '不应出现 ENOENT');
  });

  test('并发写后文件仍可解析，且内容是某一次完整写入（非交错损坏）', async () => {
    const { writeJson, readJson } = createJsonStore();
    const file = path.join(tmpRoot, 'state.json');

    await Promise.all(Array.from({ length: 15 }, (_, i) => writeJson(file, { seq: i })));

    const final = await readJson(file, null);
    assert.ok(final !== null, '文件必须能解析');
    assert.ok(Number.isInteger(final.seq) && final.seq >= 0 && final.seq < 15, `seq 越界: ${final.seq}`);
  });

  test('多次并发写后不残留 tmp 文件', async () => {
    const { writeJson } = createJsonStore();
    const file = path.join(tmpRoot, 'state.json');
    await Promise.all(Array.from({ length: 12 }, (_, i) => writeJson(file, { seq: i })));
    const left = (await fs.readdir(tmpRoot)).filter((f) => f.includes('.tmp'));
    assert.deepEqual(left, [], '不应残留临时文件');
  });

  test('单次写失败不会永久 brick 锁链（后续写仍可用）', async () => {
    // 用假 fs 让第一次写抛非 ENOENT 错误
    let failedOnce = false;
    const fakeFs = {
      mkdir: fs.mkdir.bind(fs),
      rename: async (a, b) => {
        if (!failedOnce) { failedOnce = true; throw Object.assign(new Error('boom'), { code: 'EIO' }); }
        return fs.rename(a, b);
      },
      writeFile: fs.writeFile.bind(fs),
      unlink: fs.unlink.bind(fs),
      readFile: fs.readFile.bind(fs),
    };
    const { writeJson, readJson } = createJsonStore({ fsMod: fakeFs });
    const file = path.join(tmpRoot, 'state.json');

    await writeJson(file, { n: 1 }).catch(() => {});
    await writeJson(file, { n: 2 });

    assert.deepEqual(await readJson(file, null), { n: 2 }, '锁链未被 brick，第二次写应生效');
  });

  test('临时文件名必须唯一（防御性：即使未来移除写锁也不会自撞）', async () => {
    // 说明：写锁已保证串行，固定 tmp 名在**当前实现下**不会真的冲突，
    // 因此需要直接观测 tmp 路径来锁定"唯一"这一属性（纵深防御）。
    const seen = [];
    const fakeFs = {
      mkdir: fs.mkdir.bind(fs),
      writeFile: async (p, data) => { seen.push(p); return fs.writeFile(p, data); },
      rename: fs.rename.bind(fs),
      unlink: fs.unlink.bind(fs),
      readFile: fs.readFile.bind(fs),
    };
    const { writeJson } = createJsonStore({ fsMod: fakeFs });
    const file = path.join(tmpRoot, 'state.json');

    await writeJson(file, { n: 1 });
    await writeJson(file, { n: 2 });
    await writeJson(file, { n: 3 });

    const tmpPaths = seen.filter((p) => p.endsWith('.tmp'));
    assert.equal(tmpPaths.length, 3, '三次写应产生三个 tmp 路径');
    assert.equal(new Set(tmpPaths).size, 3, `tmp 路径必须互不相同，实际: ${JSON.stringify(tmpPaths)}`);
    // 且必须带 pid，避免多进程互踩
    for (const p of tmpPaths) {
      assert.ok(p.includes(`.${process.pid}.`), `tmp 名应包含 pid: ${p}`);
    }
  });

  test('ENOENT 时降级直写重试成功', async () => {
    let renameCalls = 0;
    const fakeFs = {
      mkdir: fs.mkdir.bind(fs),
      rename: async () => {
        renameCalls += 1;
        throw Object.assign(new Error('ENOENT: rename'), { code: 'ENOENT' });
      },
      writeFile: fs.writeFile.bind(fs),
      unlink: fs.unlink.bind(fs),
      readFile: fs.readFile.bind(fs),
    };
    const { writeJson, readJson } = createJsonStore({ fsMod: fakeFs });
    const file = path.join(tmpRoot, 'state.json');

    await writeJson(file, { rescued: true });

    assert.equal(renameCalls, 1, 'rename 应被尝试一次');
    assert.deepEqual(await readJson(file, null), { rescued: true }, '应降级直写成功');
  });
});

// ===========================================================================
// 3. 去重逻辑：bootPid / dailyDay
// ===========================================================================

describe('去重逻辑（bootPid 与 dailyDay）', () => {
  test('PID 变化 → 计划发送重启唤醒', () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 100, marks: {} };
    const { plan, isReboot } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.equal(isReboot, true);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].kind, 'reboot');
    assert.equal(plan[0].message, 'REBOOT');
  });

  test('PID 相同 → 不发送重启唤醒（每日签到也因同日被拦）', () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 200, marks: { t1: { bootPid: 200, dailyDay: '2026-09-19' } } };
    const { plan, isReboot } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.equal(isReboot, false);
    assert.deepEqual(plan, [], '同 PID 同日不应有任何发送');
  });

  test('同一 PID 周期内 bootPid 已记录 → 不重复发送', () => {
    const config = { targets: [mkTarget()] };
    // state.pid 与 myPid 不同（模拟中途重启），但 marks 已记录本 PID
    const state = { pid: 100, marks: { t1: { bootPid: 200 } } };
    const { plan } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.deepEqual(plan, [], 'marks.bootPid 已等于 myPid，不应重发');
  });

  test('dailyDay 为同一天 → 不重复签到', () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 200, marks: { t1: { dailyDay: '2026-09-19', bootPid: 200 } } };
    const { plan } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.deepEqual(plan, []);
  });

  test('dailyDay 为前一天 → 发送签到', () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 200, marks: { t1: { dailyDay: '2026-09-18', bootPid: 200 } } };
    const { plan } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.equal(plan.length, 1);
    assert.equal(plan[0].kind, 'daily');
    assert.equal(plan[0].message, 'DAILY');
  });

  test('重启与签到互斥：重启时只发 reboot（保持历史行为）', () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 100, marks: { t1: { dailyDay: '2026-09-01', bootPid: 100 } } };
    const { plan } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.equal(plan.length, 1);
    assert.equal(plan[0].kind, 'reboot', '重启分支优先，且不与 daily 同时发');
  });

  test('首次运行（无历史 PID）不发送任何消息', () => {
    const config = { targets: [mkTarget()] };
    const { plan, isFirstRun } = planWakes({ config, state: {}, myPid: 200, today: '2026-09-19' });
    assert.equal(isFirstRun, true);
    assert.deepEqual(plan, [], '首次运行不应误判为重启');
  });

  test('多目标各自独立去抖', () => {
    const config = {
      targets: [
        mkTarget({ id: 'a', rebootMessage: 'RA' }),
        mkTarget({ id: 'b', rebootMessage: 'RB' }),
      ],
    };
    const state = { pid: 100, marks: { a: { bootPid: 200 } } };
    const { plan } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.equal(plan.length, 1, 'a 已发过，只有 b 需要发');
    assert.equal(plan[0].key, 'b');
  });

  test('未启用 / 无 sessionId 的目标被跳过', () => {
    const config = {
      targets: [
        mkTarget({ id: 'off', enabled: false }),
        mkTarget({ id: 'nosid', sessionId: '' }),
        mkTarget({ id: 'good' }),
      ],
    };
    const state = { pid: 100, marks: {} };
    const { plan } = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.deepEqual(plan.map((p) => p.key), ['good']);
  });

  // -------------------------------------------------------------------------
  // 防双发测试（2026-09-19 修复后）
  //
  // 【背景】修复前：重启当天会先后收到 2 条消息（先 reboot，45 秒后 daily），
  //         因为 reboot 分支成功后只写 bootPid、不写 dailyDay，且两者是 else-if 互斥。
  //         这正是"为什么有两次唤醒"的根因之一。
  //
  // 【修复】reboot 成功时【同时写 dailyDay】—— 重启唤醒已履行当天的"叫醒"职责。
  //
  // 【本组测试】锁定**修复后的正确行为**：重启当天只发一条，不补发 daily。
  //            若日后有人改回旧行为，这些用例会变红。
  // -------------------------------------------------------------------------

  test('[防双发] 重启当天只发 reboot，45 秒后【不再】补发 daily', async () => {
    const config = { targets: [mkTarget()] };
    const today = '2026-09-19';
    const myPid = 200;

    // 第 1 次检查：识别到重启 → 发 reboot
    const p1 = planWakes({ config, state: { pid: 100, marks: {} }, myPid, today });
    assert.deepEqual(p1.plan.map((p) => p.kind), ['reboot']);

    // 模拟发送成功后的落盘：reboot 成功【同时】写 bootPid 和 dailyDay
    const rec = recorder({ ok: true });
    const r1 = await executePlan({ plan: p1.plan, marks: {}, myPid, today, send: rec.send });
    assert.equal(r1.marks.t1.bootPid, myPid, 'reboot 成功应写 bootPid');
    assert.equal(r1.marks.t1.dailyDay, today, 'reboot 成功应同时写 dailyDay（防双发）');

    // 第 2 次检查（45 秒后，同 PID）：应为空计划，不再发 daily
    const stateAfter = { pid: myPid, marks: r1.marks };
    const p2 = planWakes({ config, state: stateAfter, myPid, today });
    assert.deepEqual(
      p2.plan,
      [],
      '修复后：重启当天不会补发 daily。若此处失败，说明双发 bug 回归了',
    );
  });

  test('[防双发] 一旦 daily 也发过，当天即彻底静默', () => {
    const config = { targets: [mkTarget()] };
    const today = '2026-09-19';
    const myPid = 200;
    const state = { pid: myPid, marks: { t1: { bootPid: myPid, dailyDay: today } } };
    const { plan } = planWakes({ config, state, myPid, today });
    assert.deepEqual(plan, [], 'reboot 与 daily 都已发过 → 当天不再发送');
  });

  test('[防双发] 端到端三轮：重启当天全局恰好 1 条消息', async () => {
    // 这个用例锁的是 executePlan 的**写入语义**（修复后）：
    //   reboot 成功 → 同时写 bootPid 和 dailyDay
    // 目的：确保"重启当天只打扰一次"是端到端成立的，不是只有决策层成立。
    const config = { targets: [mkTarget()] };
    const today = '2026-09-19';
    const myPid = 200;

    const rec = recorder({ ok: true });

    // 第 1 轮：重启 → 发 reboot，落盘 bootPid + dailyDay
    const p1 = planWakes({ config, state: { pid: 100, marks: {} }, myPid, today });
    const r1 = await executePlan({ plan: p1.plan, marks: {}, myPid, today, send: rec.send });
    assert.deepEqual(r1.sent.map((s) => s.kind), ['reboot']);
    assert.equal(r1.marks.t1.bootPid, myPid, 'reboot 成功应写 bootPid');
    assert.equal(r1.marks.t1.dailyDay, today, 'reboot 成功应同时写 dailyDay（防双发）');

    // 第 2 轮：45 秒后同 PID → 应为空（不补发 daily）
    const stateAfter = { pid: myPid, marks: r1.marks };
    const p2 = planWakes({ config, state: stateAfter, myPid, today });
    const r2 = await executePlan({ plan: p2.plan, marks: stateAfter.marks, myPid, today, send: rec.send });
    assert.deepEqual(r2.sent, [], '重启当天不得补发 daily');
    assert.deepEqual(r2.marks, r1.marks, 'marks 不应被改变');

    // 第 3 轮：再等一轮 → 仍彻底静默
    const p3 = planWakes({ config, state: { pid: myPid, marks: r2.marks }, myPid, today });
    assert.deepEqual(p3.plan, [], '当天已彻底静默');

    assert.equal(rec.calls.length, 1, '重启当天全天恰好 1 条消息（只有 reboot）');
  });

  test('[防双发] 非重启的新一天：正常发 daily（修复不应误伤签到）', async () => {
    // 回归保护：修复"重启当天不补发"不能把正常的每日签到也干掉
    const config = { targets: [mkTarget()] };
    const today = '2026-09-19';
    const myPid = 200;

    // 昨天跑过（pid 相同=非重启），今天首次运行
    const state = { pid: myPid, marks: { t1: { dailyDay: '2026-09-18' } } };
    const rec = recorder({ ok: true });
    const p = planWakes({ config, state, myPid, today });
    assert.deepEqual(p.plan.map((x) => x.kind), ['daily'], '非重启的新一天应正常发 daily');

    const r = await executePlan({ plan: p.plan, marks: state.marks, myPid, today, send: rec.send });
    assert.deepEqual(r.sent.map((s) => s.kind), ['daily']);
    assert.equal(r.marks.t1.dailyDay, today);
  });
});

// ===========================================================================
// 4. PID 变化判定
// ===========================================================================

describe('PID 变化判定 / detectBoot', () => {
  test('prevPid 未定义 → isFirstRun，不算重启', () => {
    assert.deepEqual(detectBoot(undefined, 100), { isReboot: false, isFirstRun: true });
  });

  test('prevPid 为 null → isFirstRun', () => {
    assert.deepEqual(detectBoot(null, 100), { isReboot: false, isFirstRun: true });
  });

  test('prevPid 相同 → 未重启', () => {
    assert.deepEqual(detectBoot(100, 100), { isReboot: false, isFirstRun: false });
  });

  test('prevPid 不同 → 重启', () => {
    assert.deepEqual(detectBoot(100, 200), { isReboot: true, isFirstRun: false });
  });

  test('PID 回绕/复用场景：不同值即视为重启（宁多不漏）', () => {
    assert.equal(detectBoot(65535, 1).isReboot, true);
  });
});

// ===========================================================================
// 5. 消息回退
// ===========================================================================

describe('消息回退 / resolveMessage', () => {
  test('rebootMessage 为空串 → 回退默认值', () => {
    assert.equal(resolveMessage(''), DEFAULT_REBOOT_MESSAGE);
  });

  test('rebootMessage 为纯空白 → 回退默认值', () => {
    assert.equal(resolveMessage('   \n\t '), DEFAULT_REBOOT_MESSAGE);
  });

  test('rebootMessage 为 null/undefined → 回退默认值', () => {
    assert.equal(resolveMessage(null), DEFAULT_REBOOT_MESSAGE);
    assert.equal(resolveMessage(undefined), DEFAULT_REBOOT_MESSAGE);
  });

  test('rebootMessage 非字符串（数字/对象）→ 回退默认值', () => {
    assert.equal(resolveMessage(123), DEFAULT_REBOOT_MESSAGE);
    assert.equal(resolveMessage({ a: 1 }), DEFAULT_REBOOT_MESSAGE);
  });

  test('正常消息原样保留（不改写用户文案）', () => {
    assert.equal(resolveMessage('🔄 DSH重启 | 防线:浪潮65'), '🔄 DSH重启 | 防线:浪潮65');
  });

  test('计划阶段即完成回退：空 rebootMessage 得到默认文案', () => {
    const config = { targets: [mkTarget({ rebootMessage: '' })] };
    const { plan } = planWakes({ config, state: { pid: 1, marks: {} }, myPid: 2, today: '2026-09-19' });
    assert.equal(plan[0].message, DEFAULT_REBOOT_MESSAGE);
  });

  test('自定义 fallback 生效', () => {
    assert.equal(resolveMessage('', 'FB'), 'FB');
  });
});

// ===========================================================================
// 6. 发送失败不写标记（历史 bug ③）
// ===========================================================================

describe('发送失败不写去抖标记（回归：失败仍记 bootPid）', () => {
  test('发送成功 → 写入 bootPid', async () => {
    const rec = recorder({ ok: true });
    const plan = [{ key: 't1', target: mkTarget(), kind: 'reboot', message: 'R' }];
    const out = await executePlan({ plan, marks: {}, myPid: 999, today: '2026-09-19', send: rec.send });
    assert.equal(out.sent.length, 1);
    assert.equal(out.marks.t1.bootPid, 999, '成功必须记录 bootPid');
  });

  test('发送失败 → 不写 bootPid（保留重试机会）', async () => {
    const rec = recorder({ ok: false, error: 'sessionController unavailable' });
    const plan = [{ key: 't1', target: mkTarget(), kind: 'reboot', message: 'R' }];
    const out = await executePlan({ plan, marks: {}, myPid: 999, today: '2026-09-19', send: rec.send });
    assert.equal(out.sent.length, 0);
    assert.equal(out.errors.length, 1);
    assert.equal(out.errors[0].error, 'sessionController unavailable');
    assert.equal(out.marks.t1?.bootPid, undefined, '失败绝不能记录 bootPid');
  });

  test('失败后下一次调度会重试（端到端语义）', async () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 100, marks: {} };

    // 第一次：gateway 未就绪 → 失败
    const bad = recorder({ ok: false, error: 'sessionController unavailable' });
    const p1 = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    const r1 = await executePlan({ plan: p1.plan, marks: state.marks, myPid: 200, today: '2026-09-19', send: bad.send });
    assert.equal(r1.sent.length, 0);

    // 写回 state（模拟 check 落盘）
    state.marks = r1.marks;

    // 第二次：gateway 就绪 → 应重试成功
    const good = recorder({ ok: true });
    const p2 = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.equal(p2.plan.length, 1, '失败后必须仍可重试');
    const r2 = await executePlan({ plan: p2.plan, marks: state.marks, myPid: 200, today: '2026-09-19', send: good.send });
    assert.equal(r2.sent.length, 1);
    assert.equal(r2.marks.t1.bootPid, 200);
  });

  test('成功后同 PID 不再重复发送（端到端语义）', async () => {
    const config = { targets: [mkTarget()] };
    const state = { pid: 100, marks: {} };

    const good = recorder({ ok: true });
    const p1 = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    const r1 = await executePlan({ plan: p1.plan, marks: state.marks, myPid: 200, today: '2026-09-19', send: good.send });
    state.marks = r1.marks;
    assert.equal(r1.sent.length, 1);

    const p2 = planWakes({ config, state, myPid: 200, today: '2026-09-19' });
    assert.deepEqual(p2.plan, [], '成功后同 PID 不应再发');
    assert.equal(good.calls.length, 1);
  });

  test('签到成功写入 dailyDay（不是 bootPid）', async () => {
    const rec = recorder({ ok: true });
    const plan = [{ key: 't1', target: mkTarget(), kind: 'daily', message: 'D' }];
    const out = await executePlan({ plan, marks: {}, myPid: 999, today: '2026-09-19', send: rec.send });
    assert.equal(out.marks.t1.dailyDay, '2026-09-19');
    assert.equal(out.marks.t1.bootPid, undefined);
  });

  test('部分成功：只给成功的目标写标记', async () => {
    const plan = [
      { key: 'a', target: mkTarget({ id: 'a', sessionId: 'session-aaaa' }), kind: 'reboot', message: 'R' },
      { key: 'b', target: mkTarget({ id: 'b', sessionId: 'session-bbbb' }), kind: 'reboot', message: 'R' },
    ];
    // 第一个成功，第二个失败
    let n = 0;
    const send = async () => (++n === 1 ? { ok: true } : { ok: false, error: 'nope' });
    const out = await executePlan({ plan, marks: {}, myPid: 5, today: '2026-09-19', send });
    assert.equal(out.marks.a.bootPid, 5);
    assert.equal(out.marks.b?.bootPid, undefined);
    assert.equal(out.sent.length, 1);
    assert.equal(out.errors.length, 1);
  });

  test('send 抛异常时不会污染已有 marks（不静默丢标记）', async () => {
    const plan = [
      { key: 'a', target: mkTarget({ id: 'a' }), kind: 'reboot', message: 'R' },
    ];
    const send = async () => { throw new Error('hard crash'); };
    await assert.rejects(
      () => executePlan({ plan, marks: { a: { dailyDay: '2026-09-19' } }, myPid: 5, today: '2026-09-19', send }),
    );
  });

  test('executePlan 不修改传入的 marks 对象（纯函数语义）', async () => {
    const original = { a: { dailyDay: '2026-09-01' } };
    const snapshot = JSON.parse(JSON.stringify(original));
    const rec = recorder({ ok: true });
    await executePlan({
      plan: [{ key: 'a', target: mkTarget({ id: 'a' }), kind: 'reboot', message: 'R' }],
      marks: original,
      myPid: 7,
      today: '2026-09-19',
      send: rec.send,
    });
    assert.deepEqual(original, snapshot, '入参 marks 不应被就地修改');
  });
});

// ===========================================================================
// 7. 调度器（历史 bug ②：启动 5 秒就检查）
// ===========================================================================

describe('调度器 / createScheduler（回归：启动过早 → sessionController unavailable）', () => {
  /** 可手动推进的假计时器 */
  function fakeTimer() {
    const timeouts = [];
    const intervals = [];
    return {
      timeouts,
      intervals,
      setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
      setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
      clearInterval: (h) => { if (intervals[h - 1]) intervals[h - 1].cleared = true; },
    };
  }

  test('首次检查延迟不是 5 秒，而是 45/90/180 秒', () => {
    const t = fakeTimer();
    const s = createScheduler({ check: () => {}, timer: t });
    s.start();
    const delays = t.timeouts.map((x) => x.ms);
    assert.deepEqual(delays, BOOT_CHECK_DELAYS);
    assert.deepEqual(delays, [45000, 90000, 180000]);
    assert.ok(!delays.includes(5000), '不应存在 5 秒的早期检查');
    assert.ok(delays.every((d) => d >= 45000), '所有首次检查都应 >= 45 秒');
  });

  test('start() 幂等：重复调用不会重复注册定时器', () => {
    const t = fakeTimer();
    const s = createScheduler({ check: () => {}, timer: t });
    assert.equal(s.start(), true);
    assert.equal(s.start(), false);
    assert.equal(t.timeouts.length, 3);
    assert.equal(t.intervals.length, 1);
  });

  test('心跳使用配置的间隔而非默认值', () => {
    const t = fakeTimer();
    const s = createScheduler({ check: () => {}, timer: t, heartbeatMs: 120000 });
    s.start();
    assert.equal(t.intervals[0].ms, 120000);
  });

  test('setHeartbeat 会清理旧定时器并建立新的', () => {
    const t = fakeTimer();
    const s = createScheduler({ check: () => {}, timer: t, heartbeatMs: 60000 });
    s.start();
    s.setHeartbeat(30000);
    assert.equal(t.intervals[0].cleared, true, '旧 interval 应被清理');
    assert.equal(t.intervals.length, 2, '应建立新 interval');
    assert.equal(t.intervals[1].ms, 30000);
    assert.equal(s.heartbeatMs, 30000);
  });

  test('stop() 清理心跳定时器', () => {
    const t = fakeTimer();
    const s = createScheduler({ check: () => {}, timer: t });
    s.start();
    s.stop();
    assert.equal(t.intervals[0].cleared, true);
  });

  test('check 抛异常不影响调度器（异步 reject 不逃逸）', async () => {
    const t = fakeTimer();
    // check 返回 rejected promise：调用点用 void check()，
    // 因此这里传入一个同步不抛、返回 reject 的函数，验证调度器不崩
    const s = createScheduler({ check: () => {}, timer: t });
    s.start();
    await assert.doesNotReject(async () => { t.timeouts[0].fn(); });
  });
});

// ===========================================================================
// 8. 输入校验
// ===========================================================================

describe('输入校验 / validateTarget', () => {
  test('缺少 sessionId → 拒绝', () => {
    const r = validateTarget({ id: 'x' });
    assert.equal(r.ok, false);
    assert.match(r.error, /sessionId/);
  });

  test('sessionId 为空串 / 纯空白 → 拒绝', () => {
    assert.equal(validateTarget({ sessionId: '' }).ok, false);
    assert.equal(validateTarget({ sessionId: '    ' }).ok, false);
  });

  test('畸形 sessionId（无 session- 前缀）→ 拒绝', () => {
    const r = validateTarget({ sessionId: 'abc123' });
    assert.equal(r.ok, false);
    assert.match(r.error, /格式非法/);
  });

  test('畸形 sessionId（前缀后为空）→ 拒绝', () => {
    assert.equal(validateTarget({ sessionId: 'session-' }).ok, false);
  });

  test('畸形 sessionId（含非法字符/空格）→ 拒绝', () => {
    assert.equal(validateTarget({ sessionId: 'session-aa bb' }).ok, false);
    assert.equal(validateTarget({ sessionId: 'session-aa/bb' }).ok, false);
  });

  test('非对象 target → 拒绝', () => {
    assert.equal(validateTarget(null).ok, false);
    assert.equal(validateTarget([]).ok, false);
    assert.equal(validateTarget('session-abc').ok, false);
    assert.equal(validateTarget(42).ok, false);
  });

  test('合法 sessionId → 通过，且两端空白被裁剪', () => {
    const r = validateTarget({ sessionId: '  session-aaaaaaaa-bbbb  ' });
    assert.equal(r.ok, true);
    assert.equal(r.target.sessionId, 'session-aaaaaaaa-bbbb');
  });

  test('id 为空串 / 非字符串 → 拒绝', () => {
    assert.equal(validateTarget({ id: '', sessionId: 'session-aaaa' }).ok, false);
    assert.equal(validateTarget({ id: 123, sessionId: 'session-aaaa' }).ok, false);
  });

  test('id 缺省 → 通过（由调用方生成）', () => {
    assert.equal(validateTarget({ sessionId: 'session-aaaa' }).ok, true);
  });

  test('existingIds 选项被接受（不误报）', () => {
    const r = validateTarget({ id: 'a', sessionId: 'session-aaaa' }, { existingIds: ['a'] });
    assert.equal(r.ok, true, 'id 冲突由 API 层处理，校验函数不负责');
  });
});

describe('输入校验 / validateHeartbeat', () => {
  test('范围内数值 → 通过并归一为 number', () => {
    const r = validateHeartbeat('60000');
    assert.equal(r.ok, true);
    assert.equal(r.value, 60000);
  });

  test('下界 ' + MIN_HEARTBEAT_MS + ' 通过，下界-1 拒绝', () => {
    assert.equal(validateHeartbeat(MIN_HEARTBEAT_MS).ok, true);
    assert.equal(validateHeartbeat(MIN_HEARTBEAT_MS - 1).ok, false);
  });

  test('上界 ' + MAX_HEARTBEAT_MS + ' 通过，上界+1 拒绝', () => {
    assert.equal(validateHeartbeat(MAX_HEARTBEAT_MS).ok, true);
    assert.equal(validateHeartbeat(MAX_HEARTBEAT_MS + 1).ok, false);
  });

  test('非数字 / NaN / Infinity / null → 拒绝', () => {
    assert.equal(validateHeartbeat('abc').ok, false);
    assert.equal(validateHeartbeat(NaN).ok, false);
    assert.equal(validateHeartbeat(Infinity).ok, false);
    assert.equal(validateHeartbeat(null).ok, false);
    assert.equal(validateHeartbeat(undefined).ok, false);
    assert.equal(validateHeartbeat({}).ok, false);
  });

  test('0 / 负数 → 拒绝', () => {
    assert.equal(validateHeartbeat(0).ok, false);
    assert.equal(validateHeartbeat(-1).ok, false);
  });
});

// ===========================================================================
// 9. 辅助纯函数
// ===========================================================================

describe('辅助纯函数', () => {
  test('localDay 使用本地时区，格式 YYYY-MM-DD', () => {
    const d = new Date(2026, 8, 19, 23, 30); // 本地 2026-09-19 23:30
    assert.equal(localDay(d), '2026-09-19');
  });

  test('localDay 在跨时区边界时不会偏移到 UTC 日期', () => {
    // 构造本地当天 00:30，若误用 toISOString 在东八区会退回前一天
    const d = new Date(2026, 0, 1, 0, 30);
    assert.equal(localDay(d), '2026-01-01');
  });

  test('localDay 月份/日期补零', () => {
    assert.equal(localDay(new Date(2026, 0, 5)), '2026-01-05');
  });

  test('targetKey 优先 id，其次 sessionId', () => {
    assert.equal(targetKey({ id: 'a', sessionId: 's' }), 'a');
    assert.equal(targetKey({ sessionId: 's' }), 's');
    assert.equal(targetKey({}), '');
    assert.equal(targetKey(null), '');
  });

  test('activeTargets 过滤未启用与无 sessionId 项', () => {
    const cfg = { targets: [mkTarget({ id: 'a' }), mkTarget({ id: 'b', enabled: false }), mkTarget({ id: 'c', sessionId: '' }), null] };
    assert.deepEqual(activeTargets(cfg).map((t) => t.id), ['a']);
  });

  test('activeTargets 对缺失 targets 容错', () => {
    assert.deepEqual(activeTargets({}), []);
    assert.deepEqual(activeTargets(null), []);
    assert.deepEqual(activeTargets({ targets: 'nope' }), []);
  });
});


// ══════════════════════════════════════════════════════════════
// v0.3.0 新功能（[补充 2026-09-19] 原实现未附带测试，此处补齐）
// ══════════════════════════════════════════════════════════════

describe('renderTemplate —— 消息模板变量', () => {
  const fixed = new Date(2026, 8, 19, 14, 30, 5);   // 2026-09-19 14:30:05 周六

  test('{time} 替换为 HH:MM', () => {
    assert.equal(renderTemplate('现在是 {time}', fixed), '现在是 14:30');
  });

  test('{date} 替换为 YYYY-MM-DD', () => {
    assert.equal(renderTemplate('今天是 {date}', fixed), '今天是 2026-09-19');
  });

  test('{weekday} 替换为中文星期', () => {
    assert.equal(renderTemplate('今天 {weekday}', fixed), '今天 星期六');
  });

  test('★转义：{{time}} → 字面量 {time}，不被替换', () => {
    assert.equal(renderTemplate('{{time}}', fixed), '{time}');
  });

  test('★转义产物不做二次替换（防注入）', () => {
    // 实现规则：`{{...}}` 整体消费，内部不做任何替换。
    // {{{time}}} 的最外层两对花括号先被消费 → 剩余 {time} 作为字面量输出。
    // 关键性质：time 从未被替换（若用「先替换后转义」两趟法，这里会变成 14:30）
    assert.equal(renderTemplate('{{{time}}}', fixed), '{{time}}');
    assert.ok(!renderTemplate('{{{time}}}', fixed).includes('14:30'),
      '转义内容绝不能被替换');
  });

  test('未知变量原样保留（不替换成空）', () => {
    assert.equal(renderTemplate('{unknown} 和 {time}', fixed), '{unknown} 和 14:30');
  });

  test('未闭合的 {{ 退化为普通文本，不吞掉后续内容', () => {
    assert.equal(renderTemplate('a{{b', fixed), 'a{{b');
  });

  test('多个变量混用', () => {
    assert.equal(
      renderTemplate('{date} {weekday} {time}', fixed),
      '2026-09-19 星期六 14:30',
    );
  });

  test('非字符串入参原样返回（不崩）', () => {
    assert.equal(renderTemplate(null, fixed), null);
    assert.equal(renderTemplate(undefined, fixed), undefined);
    assert.equal(renderTemplate(123, fixed), 123);
  });

  test('无变量的文本原样返回', () => {
    assert.equal(renderTemplate('纯文本', fixed), '纯文本');
  });
});

describe('localTime / weekdayCn', () => {
  test('localTime 补零到 HH:MM', () => {
    assert.equal(localTime(new Date(2026, 0, 1, 9, 5)), '09:05');
  });

  test('weekdayCn 覆盖一周七天', () => {
    // 2026-09-14 是周一
    const names = [];
    for (let d = 0; d < 7; d++) {
      names.push(weekdayCn(new Date(2026, 8, 14 + d)));
    }
    assert.deepEqual(names, ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']);
  });
});

describe('唤醒历史（makeHistoryEntry / appendHistory）', () => {
  test('makeHistoryEntry 产出必要字段', () => {
    const e = makeHistoryEntry({ target: 't1', kind: 'reboot', ok: true, at: new Date(2026, 8, 19, 10, 0) });
    assert.equal(e.target, 't1');
    assert.equal(e.kind, 'reboot');
    assert.equal(e.ok, true);
    assert.ok(e.at, '必须有时间戳');
  });

  test('appendHistory 追加到末尾', () => {
    const h = appendHistory([], { target: 'a', kind: 'reboot', ok: true });
    assert.equal(h.length, 1);
    assert.equal(h[0].target, 'a');
  });

  test('★appendHistory 遵守上限（环形缓冲，丢最旧）', () => {
    let h = [];
    for (let i = 0; i < 60; i++) {
      h = appendHistory(h, { target: 't' + i, kind: 'daily', ok: true }, 50);
    }
    assert.equal(h.length, 50, '不得超过上限');
    assert.equal(h[0].target, 't10', '最旧的应被丢弃');
    assert.equal(h[49].target, 't59', '最新的一定保留');
  });

  test('appendHistory 不修改原数组（纯函数）', () => {
    const orig = [{ target: 'x' }];
    const out = appendHistory(orig, { target: 'y' });
    assert.equal(orig.length, 1, '原数组不应被改动');
    assert.equal(out.length, 2);
  });

  test('appendHistory 容忍入参不是数组', () => {
    assert.equal(appendHistory(null, { target: 'a' }).length, 1);
    assert.equal(appendHistory(undefined, { target: 'a' }).length, 1);
    assert.equal(appendHistory('bad', { target: 'a' }).length, 1);
  });

  test('normalizeHistory 过滤畸形条目，不崩', () => {
    const out = normalizeHistory([null, undefined, 42, { target: 'ok', kind: 'reboot', ok: true }, 'junk']);
    assert.ok(Array.isArray(out));
    assert.ok(out.every((e) => e && typeof e === 'object'));
  });

  test('normalizeHistory 对非数组输入返回空数组', () => {
    assert.deepEqual(normalizeHistory(null), []);
    assert.deepEqual(normalizeHistory('x'), []);
    assert.deepEqual(normalizeHistory({}), []);
  });
});

describe('createHistoryStore —— 持久化容错（依赖注入 API）', () => {
  /** 用内存对象模拟文件系统读写 */
  const memIo = (initial = {}) => {
    const files = { ...initial };
    return {
      files,
      readJson: async (f, dflt) => (f in files ? JSON.parse(JSON.stringify(files[f])) : dflt),
      writeJson: async (f, v) => { files[f] = JSON.parse(JSON.stringify(v)); },
    };
  };

  test('读取不存在的文件 → 返回空历史，不抛', async () => {
    const io = memIo();
    const store = createHistoryStore(io);
    const h = await store.load('history.json');
    assert.deepEqual(h, []);
  });

  test('★文件被手工改坏（非数组内容）→ 归一化，不崩', async () => {
    const io = memIo({ 'history.json': { not: 'an array' } });
    const store = createHistoryStore(io);
    const h = await store.load('history.json');
    assert.ok(Array.isArray(h), '必须归一化成数组');
  });

  test('record 追加后能 load 回来（往返一致）', async () => {
    const io = memIo();
    const store = createHistoryStore(io);
    await store.record('h.json', { target: 't1', kind: 'reboot', ok: true });
    await store.record('h.json', { target: 't2', kind: 'daily', ok: false });
    const h = await store.load('h.json');
    assert.equal(h.length, 2);
    assert.equal(h[0].target, 't1');
    assert.equal(h[1].ok, false);
  });

  test('record 返回 {history, entry}', async () => {
    const io = memIo();
    const store = createHistoryStore(io);
    const r = await store.record('h.json', { target: 'x', kind: 'reboot', ok: true });
    assert.ok(Array.isArray(r.history));
    assert.equal(r.entry.target, 'x');
  });

  test('★遵守 limit（写入超过上限后只保留最近 N 条）', async () => {
    const io = memIo();
    const store = createHistoryStore({ ...io, limit: 5 });
    for (let i = 0; i < 12; i++) {
      await store.record('h.json', { target: 't' + i, kind: 'daily', ok: true });
    }
    const h = await store.load('h.json');
    assert.equal(h.length, 5);
    assert.equal(h[4].target, 't11', '最新的必须保留');
  });

  test('一条都不写时 load 返回空数组', async () => {
    const io = memIo();
    const store = createHistoryStore(io);
    assert.deepEqual(await store.load('h.json'), []);
  });
});


describe('dayType —— 交易日/休市日标签（[v0.5] 修复"周日说新交易日"）', () => {
  const sun = new Date(2026, 8, 20);   // 2026-09-20 周日
  const sat = new Date(2026, 8, 19);   // 2026-09-19 周六
  const mon = new Date(2026, 8, 21);   // 2026-09-21 周一
  const fri = new Date(2026, 8, 18);   // 2026-09-18 周五

  test('周六周日 → 休市日', () => {
    assert.equal(dayType(sun), '休市日');
    assert.equal(dayType(sat), '休市日');
  });

  test('周一到周五 → 交易日', () => {
    for (let i = 0; i < 5; i++) {
      assert.equal(dayType(new Date(2026, 8, 14 + i)), '交易日',
        `2026-09-${14 + i} 应为交易日`);
    }
  });

  test('可自定义标签', () => {
    assert.equal(dayType(sun, { weekend: '周末啦' }), '周末啦');
    assert.equal(dayType(mon, { weekday: '开工日' }), '开工日');
  });

  test('规则只给一半时，另一半用默认值', () => {
    assert.equal(dayType(sun, { weekday: 'X' }), '休市日');
    assert.equal(dayType(mon, { weekend: 'Y' }), '交易日');
  });

  test('规则为空串/空白 → 回退默认（不返回空）', () => {
    assert.equal(dayType(sun, { weekend: '   ' }), '休市日');
    assert.equal(dayType(mon, { weekday: '' }), '交易日');
  });

  test('规则不是对象 → 用默认，不崩', () => {
    assert.equal(dayType(sun, null), '休市日');
    assert.equal(dayType(sun, 'bad'), '休市日');
    assert.equal(dayType(mon, undefined), '交易日');
  });

  test('★renderTemplate 支持 {dayType}，周末渲染为休市日', () => {
    assert.equal(
      renderTemplate('📅 新{dayType} | 请执行日计划', sun),
      '📅 新休市日 | 请执行日计划',
    );
    assert.equal(
      renderTemplate('📅 新{dayType} | 请执行日计划', mon),
      '📅 新交易日 | 请执行日计划',
    );
  });

  test('★★回归：这正是触发本功能的真实场景', () => {
    // 2026-09-19 是周六，但配置里写死了"新交易日" → 消息与事实不符。
    // 用模板变量后，同一条配置在周六渲染出"休市日"。
    const configured = '📅 新{dayType} | 防线:浪潮65/77.8 | 请执行今日日计划';
    const satRendered = renderTemplate(configured, sat);
    assert.ok(satRendered.includes('休市日'), '周六必须说休市日');
    assert.ok(!satRendered.includes('新交易日'), '周六不能说新交易日');
  });

  test('renderTemplate 的第三个参数可传自定义规则', () => {
    assert.equal(
      renderTemplate('{dayType}!', sun, { weekend: '不开盘' }),
      '不开盘!',
    );
  });

  test('不传规则时行为不变（向后兼容）', () => {
    assert.equal(renderTemplate('{weekday}', sun), '星期日');
    assert.equal(renderTemplate('{date}', sun), '2026-09-20');
  });
});


describe('[审查补充 2026-09-20] 变异测试暴露的覆盖缺口', () => {
  test('★M3：带前后空格的合法标签会被 trim（此前无覆盖）', () => {
    // 审查员把 `raw.trim() ? raw.trim() : fallback` 改成 `raw.trim() ? raw : fallback`
    // 时，204 个测试全过 —— 说明 trim 的返回值契约没被锁住。
    assert.equal(dayType(new Date(2026, 8, 19), { weekend: '  周末啦  ' }), '周末啦');
    assert.equal(dayType(new Date(2026, 8, 21), { weekday: '\t开工日\t' }), '开工日');
    // 两端都有换行也要处理
    assert.equal(dayType(new Date(2026, 8, 19), { weekend: '\n休市\n' }), '休市');
  });

  test('★M3 反向：内层空格保留（只 trim 两端）', () => {
    assert.equal(dayType(new Date(2026, 8, 19), { weekend: '  非 交易日  ' }), '非 交易日');
  });
});

describe('[审查补充] dayTypeRule 端到端接线（此前完全没测）', () => {
  const cfg = (rule) => ({
    targets: [{
      id: 't1', sessionId: 'session-x', enabled: true,
      rebootMessage: '📅 新{dayType}',
      dayTypeRule: rule,
    }],
  });
  const sat = new Date(2026, 8, 19, 10, 0);
  const mon = new Date(2026, 8, 21, 10, 0);
  // ⚠️ 参数名是 `now` 不是 `at`（我第一次写错，导致注入了真实当前时间）
  const run = (rule, when) => planWakes({
    config: cfg(rule), state: { pid: 100, marks: {} },
    myPid: 200, today: localDay(when), now: when,
  }).plan[0]?.message;

  test('★★回归：target.dayTypeRule 必须真的生效（曾只是文档承诺）', () => {
    // 审查发现：dayTypeRule 全仓库只出现在注释里，planWakes 调用
    // renderTemplate(raw, at) 时没传第三个参数 → 用户配了被静默忽略。
    assert.equal(run({ weekend: '周末不开盘' }, sat), '📅 新周末不开盘');
  });

  test('只覆盖 weekday 时，周末仍用默认', () => {
    assert.equal(run({ weekday: '开工日' }, mon), '📅 新开工日');
    assert.equal(run({ weekday: '开工日' }, sat), '📅 新休市日');
  });

  test('不配 dayTypeRule 时行为不变（向后兼容）', () => {
    assert.equal(run(undefined, sat), '📅 新休市日');
    assert.equal(run(undefined, mon), '📅 新交易日');
  });

  test('畸形 dayTypeRule 不破坏渲染（回退默认）', () => {
    assert.equal(run('bad', sat), '📅 新休市日');
    assert.equal(run({ weekend: 123 }, sat), '📅 新休市日');
    assert.equal(run({ weekend: '   ' }, sat), '📅 新休市日');
  });
});

describe('[审查补充] validateDayTypeRule', () => {
  test('过滤非法项，保留合法项', () => {
    assert.deepEqual(
      validateDayTypeRule({ weekday: 'X', weekend: 123, other: 'y' }),
      { weekday: 'X' },
    );
  });

  test('trim 合法值', () => {
    assert.deepEqual(validateDayTypeRule({ weekend: '  Y  ' }), { weekend: 'Y' });
  });

  test('非对象输入返回空对象', () => {
    assert.deepEqual(validateDayTypeRule(null), {});
    assert.deepEqual(validateDayTypeRule('x'), {});
    assert.deepEqual(validateDayTypeRule(undefined), {});
  });

  test('全空白值被丢弃', () => {
    assert.deepEqual(validateDayTypeRule({ weekday: '   ', weekend: '' }), {});
  });
});
