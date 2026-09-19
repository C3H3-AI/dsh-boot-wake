/**
 * dsh-boot-wake v0.4.0 —— 装配层集成测试（index.js / apply）
 *
 * 单元测试只覆盖 core.js 的纯逻辑；这个文件把**真实的 apply()** 接到一个
 * 假 DSH 上下文上跑通，验证最容易出错、也最难靠纯函数测到的部分：
 *   · state.json 里顺延队列的**真实落盘与重启恢复**
 *   · /api/boot-wake 的 GET/POST 行为（quiet 校验、nextWake、flush-deferred）
 *   · 老配置（无 quiet 字段）加载后行为不变
 *   · 新目标默认开启免打扰
 *
 * 做法：每个用例前设置 DSH_HOME 到临时目录，再动态 import lib/index.js。
 * 因为 index.js 在**模块加载时**就计算 CONFIG_FILE/STATE_FILE，
 * 所以必须用带时间戳的 query 参数绕过 ESM 模块缓存，才能让每个用例独立。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const INDEX_PATH = path.resolve(import.meta.dirname, '../lib/index.js');

let tmpHome;
let originalHome;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'boot-wake-int-'));
  originalHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpHome;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalHome;
  await fs.rm(tmpHome, { recursive: true, force: true });
});

const bootDir = () => path.join(tmpHome, 'boot-wake');
const configFile = () => path.join(bootDir(), 'config.json');
const stateFile = () => path.join(bootDir(), 'state.json');
const historyFile = () => path.join(bootDir(), 'history.json');

const SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/**
 * 加载一份全新的 index.js（绕过 ESM 缓存），并挂到一个假 ctx 上。
 *
 * @param {{config?:object, state?:object, now?:Date}} seed 预置的磁盘状态
 * @returns {{mod:object, ctx:object, sent:Array, route:Function, status:object}}
 */
async function bootPlugin({ config, state, now } = {}) {
  await fs.mkdir(bootDir(), { recursive: true });
  if (config !== undefined) await fs.writeFile(configFile(), JSON.stringify(config, null, 2));
  if (state !== undefined) await fs.writeFile(stateFile(), JSON.stringify(state, null, 2));

  // 每个用例一个独立模块实例（?t= 破坏缓存命中）
  const mod = await import(`${pathToFileURL(INDEX_PATH).href}?t=${Date.now()}-${Math.random()}`);

  const sent = [];
  const handlers = [];
  const disposers = [];

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    // 假 gateway：记录发送内容
    typertGateway: {
      async invoke({ args }) {
        const text = args?.request?.content?.[0]?.text ?? '';
        sent.push({ sessionId: args?.request?.sessionId, text });
        return { ok: true };
      },
    },
    // 计时器：一律不真正触发，避免测试期间有后台心跳干扰
    timer: { timeout: () => () => {}, interval: () => () => {} },
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval() {},
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
    on() {},
    webServer: {
      register(spec) { handlers.push(spec); return () => {}; },
    },
  };

  // 注入假时钟（若 core 支持；当前实现用 new Date()，这里仅记录意图）
  void now;

  mod.apply(ctx);

  const route = handlers.find((x) => x.path === '/api/boot-wake')?.handler;
  assert.ok(route, '应注册 /api/boot-wake 路由');

  return { mod, ctx, sent, route, handlers };
}

/** 造一个假的 req/res 对，直接调用路由 handler */
async function callApi(route, method = 'GET', body = null) {
  const req = {
    method,
    on(event, cb) {
      if (event === 'data' && body !== null) cb(Buffer.from(JSON.stringify(body)));
      if (event === 'end') cb();
      return this;
    },
    destroy() {},
  };
  let statusCode = 0;
  let payload = '';
  const res = {
    writeHead(code) { statusCode = code; return this; },
    end(chunk) { if (chunk) payload += chunk; },
  };
  await route(req, res);
  let json = null;
  try { json = JSON.parse(payload); } catch { /* 非 JSON 响应 */ }
  return { statusCode, json, raw: payload };
}

/** 等待若干轮事件循环，让 fire-and-forget 的历史写入落盘 */
const settle = () => new Promise((r) => setTimeout(r, 30));

const readJson = async (f, fb = null) => {
  try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return fb; }
};

// ===========================================================================
// 1. 向前兼容
// ===========================================================================

describe('装配层 / 向前兼容（老配置无 quiet 字段）', () => {
  test('★GET 返回老目标时补上 quiet=关闭（不改变升级前行为）', async () => {
    const { route } = await bootPlugin({
      config: {
        enabled: true,
        heartbeatMs: 60000,
        targets: [{ id: 'legacy', name: '老目标', sessionId: SID, rebootMessage: 'R', dailyMessage: 'D', enabled: true }],
      },
      state: { pid: 1, marks: {} },
    });

    const r = await callApi(route, 'GET');
    assert.equal(r.statusCode, 200);
    const t = r.json.config.targets[0];
    assert.equal(t.id, 'legacy');
    assert.equal(t.quiet.enabled, false, '★老配置必须视为关闭');
    assert.equal(t.quiet.from, '23:00', '但字段要给出可用默认值供前端回填');
    assert.equal(t.quiet.to, '08:00');
  });

  test('★GET 不写回配置文件（只读接口不得篡改用户配置）', async () => {
    const original = {
      enabled: true,
      heartbeatMs: 60000,
      targets: [{ id: 'legacy', name: 'L', sessionId: SID, rebootMessage: 'R', enabled: true }],
    };
    const { route } = await bootPlugin({ config: original, state: { pid: 1, marks: {} } });
    await callApi(route, 'GET');
    const after = await readJson(configFile());
    assert.deepEqual(after, original, 'GET 后磁盘配置必须原样不动');
  });
});

// ===========================================================================
// 2. 新增目标默认开启免打扰
// ===========================================================================

describe('装配层 / 新增目标默认免打扰', () => {
  test('★add 不传 quiet → 默认开启 23:00→08:00 defer', async () => {
    const { route } = await bootPlugin({ config: { enabled: true, heartbeatMs: 60000, targets: [] }, state: { pid: 1, marks: {} } });

    const r = await callApi(route, 'POST', { action: 'add', target: { id: 'new1', name: '新', sessionId: SID, rebootMessage: 'R' } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.json));
    assert.equal(r.json.quiet.enabled, true, '★新目标默认开启免打扰');
    assert.equal(r.json.quiet.from, '23:00');
    assert.equal(r.json.quiet.to, '08:00');
    assert.equal(r.json.quiet.mode, 'defer');

    const cfg = await readJson(configFile());
    assert.equal(cfg.targets[0].quiet.enabled, true, '磁盘上也必须是开启的');
  });

  test('add 显式传 quiet.enabled=false → 尊重用户选择', async () => {
    const { route } = await bootPlugin({ config: { enabled: true, heartbeatMs: 60000, targets: [] }, state: { pid: 1, marks: {} } });
    const r = await callApi(route, 'POST', {
      action: 'add',
      target: { id: 'n2', sessionId: SID, quiet: { enabled: false, from: '23:00', to: '08:00', mode: 'defer' } },
    });
    assert.equal(r.json.quiet.enabled, false);
  });

  test('add 传非法 quiet → 400 且不落盘', async () => {
    const { route } = await bootPlugin({ config: { enabled: true, heartbeatMs: 60000, targets: [] }, state: { pid: 1, marks: {} } });
    const r = await callApi(route, 'POST', {
      action: 'add',
      target: { id: 'n3', sessionId: SID, quiet: { enabled: true, from: '99:99', to: '08:00', mode: 'defer' } },
    });
    assert.equal(r.statusCode, 400, '非法时间必须被拒');
    const cfg = await readJson(configFile());
    assert.deepEqual(cfg.targets, [], '被拒后不得留下半个目标');
  });
});

// ===========================================================================
// 3. update 与 quiet 校验
// ===========================================================================

describe('装配层 / update quiet', () => {
  const seed = () => ({
    config: {
      enabled: true,
      heartbeatMs: 60000,
      targets: [{ id: 't1', name: 'T1', sessionId: SID, rebootMessage: 'R', dailyMessage: 'D', enabled: true, quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } }],
    },
    state: { pid: 1, marks: {} },
  });

  test('改时段 → 落盘且归一化补零', async () => {
    const { route } = await bootPlugin(seed());
    const r = await callApi(route, 'POST', {
      action: 'update', target: { id: 't1', quiet: { enabled: true, from: '22:30', to: '7:15', mode: 'skip' } },
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.json));
    const cfg = await readJson(configFile());
    assert.deepEqual(cfg.targets[0].quiet, { enabled: true, from: '22:30', to: '07:15', mode: 'skip' });
  });

  test('非法 mode → 400', async () => {
    const { route } = await bootPlugin(seed());
    const r = await callApi(route, 'POST', {
      action: 'update', target: { id: 't1', quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'nope' } },
    });
    assert.equal(r.statusCode, 400);
  });

  test('目标不存在 → 404', async () => {
    const { route } = await bootPlugin(seed());
    const r = await callApi(route, 'POST', {
      action: 'update', target: { id: 'ghost', quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } },
    });
    assert.equal(r.statusCode, 404);
  });

  test('★不带 quiet 的 update（如切换 enabled）不得污染 quiet 字段', async () => {
    const { route } = await bootPlugin(seed());
    await callApi(route, 'POST', { action: 'update', target: { id: 't1', enabled: false } });
    const cfg = await readJson(configFile());
    assert.equal(cfg.targets[0].enabled, false);
    assert.deepEqual(cfg.targets[0].quiet, { enabled: true, from: '23:00', to: '08:00', mode: 'defer' }, 'quiet 应原样保留');
  });
});

// ===========================================================================
// 4. nextWake 预告
// ===========================================================================

describe('装配层 / nextWake', () => {
  test('★GET 始终返回 nextWake 对象（字段齐全）', async () => {
    const { route } = await bootPlugin({
      config: { enabled: true, heartbeatMs: 60000, targets: [{ id: 't1', sessionId: SID, rebootMessage: 'R', enabled: true }] },
      state: { pid: 1, marks: {} },
    });
    const r = await callApi(route, 'GET');
    assert.ok(r.json.nextWake, '必须有 nextWake 字段');
    assert.equal(typeof r.json.nextWake.reason, 'string');
    assert.ok('at' in r.json.nextWake);
    assert.ok('quietUntil' in r.json.nextWake);
  });

  test('★有顺延待发 → nextWake 指向解禁时刻', async () => {
    const { route } = await bootPlugin({
      config: { enabled: true, heartbeatMs: 60000, targets: [{ id: 't1', sessionId: SID, rebootMessage: 'R', enabled: true, quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } }] },
      state: {
        pid: 1,
        marks: {},
        deferredList: [{ key: 't1', target: 't1', name: 'T1', sessionId: SID, kind: 'reboot', message: 'R', deferred: true, at: '2026-09-20T08:00:00+08:00' }],
      },
    });
    const r = await callApi(route, 'GET');
    assert.equal(r.json.nextWake.reason, '免打扰结束后顺延唤醒');
    assert.equal(r.json.nextWake.at, '2026-09-20T08:00:00+08:00');
    assert.equal(r.json.state.deferredList.length, 1, 'state 里应能看到待发队列');
  });
});

// ===========================================================================
// 5. flush-deferred
// ===========================================================================

describe('装配层 / flush-deferred 手动补发', () => {
  const pendingState = () => ({
    pid: 1,
    marks: {},
    deferredList: [
      { key: 't1', target: 't1', name: 'T1', sessionId: SID, kind: 'reboot', message: 'LATER', deferred: true, at: '2099-01-01T08:00:00+08:00' },
    ],
  });

  test('★立即补发：消息带 ⏳ 前缀，队列清空，历史留痕', async () => {
    const { route, sent } = await bootPlugin({
      config: { enabled: true, heartbeatMs: 60000, targets: [{ id: 't1', name: 'T1', sessionId: SID, rebootMessage: 'R', enabled: true, quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } }] },
      state: pendingState(),
    });

    const r = await callApi(route, 'POST', { action: 'flush-deferred' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.json));
    assert.equal(r.json.sent, 1);
    assert.equal(r.json.remain, 0);

    assert.equal(sent.length, 1, '应真的调用了一次 gateway');
    assert.ok(sent[0].text.startsWith('⏳'), `补发消息应带 ⏳ 前缀，实际: ${sent[0].text}`);
    assert.ok(sent[0].text.includes('LATER'));

    const st = await readJson(stateFile());
    assert.ok(!('deferredList' in st), '补发成功后队列应清空');
  });

  test('★手动补发也写历史（可追溯）', async () => {
    const { route } = await bootPlugin({
      config: { enabled: true, heartbeatMs: 60000, targets: [{ id: 't1', name: 'T1', sessionId: SID, rebootMessage: 'R', enabled: true, quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } }] },
      state: pendingState(),
    });
    await callApi(route, 'POST', { action: 'flush-deferred' });
    await settle();
    const hist = await readJson(historyFile(), []);
    assert.equal(hist.length, 1);
    assert.equal(hist[0].deferred, true, '历史里应标记为顺延补发');
  });

  test('空队列时 flush 是安全的 no-op', async () => {
    const { route } = await bootPlugin({
      config: { enabled: true, heartbeatMs: 60000, targets: [{ id: 't1', sessionId: SID, enabled: true }] },
      state: { pid: 1, marks: {} },
    });
    const r = await callApi(route, 'POST', { action: 'flush-deferred' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json.sent, 0);
  });
});

// ===========================================================================
// 6. 老行为不能被破坏
// ===========================================================================

describe('装配层 / 不破坏既有行为', () => {
  const baseConfig = () => ({
    enabled: true,
    heartbeatMs: 60000,
    targets: [{ id: 't1', name: 'T1', sessionId: SID, rebootMessage: 'R', dailyMessage: 'D', enabled: true }],
  });

  test('unknown action 仍返回 400（错误契约不变）', async () => {
    const { route } = await bootPlugin({ config: baseConfig(), state: { pid: 1, marks: {} } });
    const r = await callApi(route, 'POST', { action: 'no-such-action' });
    assert.equal(r.statusCode, 400);
  });

  test('toggle / interval / clear-history / delete 仍可用', async () => {
    const { route } = await bootPlugin({ config: baseConfig(), state: { pid: 1, marks: {} } });

    const t = await callApi(route, 'POST', { action: 'toggle' });
    assert.equal(t.json.enabled, false);
    await callApi(route, 'POST', { action: 'toggle' });   // 还原

    const iv = await callApi(route, 'POST', { action: 'interval', value: 30000 });
    assert.equal(iv.json.ok, true);
    assert.equal((await readJson(configFile())).heartbeatMs, 30000);

    const ch = await callApi(route, 'POST', { action: 'clear-history' });
    assert.equal(ch.json.ok, true);

    const del = await callApi(route, 'POST', { action: 'delete', id: 't1' });
    assert.equal(del.json.removed, 1);
  });

  test('test 动作仍能直接发送（且不受免打扰影响 —— 用户主动点的）', async () => {
    const { route, sent } = await bootPlugin({ config: baseConfig(), state: { pid: 1, marks: {} } });
    const r = await callApi(route, 'POST', { action: 'test', id: 't1', kind: 'reboot' });
    assert.equal(r.json.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, 'R');
  });

  test('★GET 的 config.targets 保留 v0.3.0 全部字段', async () => {
    const { route } = await bootPlugin({ config: baseConfig(), state: { pid: 1, marks: {} } });
    const r = await callApi(route, 'GET');
    const t = r.json.config.targets[0];
    for (const k of ['id', 'name', 'sessionId', 'rebootMessage', 'dailyMessage', 'enabled']) {
      assert.ok(k in t, `缺少字段 ${k}`);
    }
    assert.ok('status' in r.json);
    assert.ok('history' in r.json);
    assert.ok('state' in r.json);
  });

  test('★state.json 不含 deferredList 时不会凭空造出来（GET 只读）', async () => {
    const { route } = await bootPlugin({ config: baseConfig(), state: { pid: 1, marks: { t1: { dailyDay: '2026-09-20' } } } });
    await callApi(route, 'GET');
    const st = await readJson(stateFile());
    assert.ok(!('deferredList' in st), 'GET 不应写入任何东西');
    assert.deepEqual(st.marks, { t1: { dailyDay: '2026-09-20' } });
  });
});

// ===========================================================================
// 7. 重启恢复：顺延队列不丢
// ===========================================================================

describe('装配层 / 重启不丢顺延消息', () => {
  test('★模拟重启：state.json 里的队列在新进程加载后仍完整可读', async () => {
    // 第一次启动 → 写入一条待发
    const { route: r1 } = await bootPlugin({
      config: { enabled: true, heartbeatMs: 60000, targets: [{ id: 't1', name: 'T1', sessionId: SID, rebootMessage: 'R', enabled: true, quiet: { enabled: true, from: '23:00', to: '08:00', mode: 'defer' } }] },
      state: {
        pid: 1,
        marks: {},
        deferredList: [{ key: 't1', target: 't1', name: 'T1', sessionId: SID, kind: 'reboot', message: 'SURVIVE', deferred: true, at: '2099-01-01T08:00:00+08:00' }],
      },
    });
    const g1 = await callApi(r1, 'GET');
    assert.equal(g1.json.state.deferredList[0].message, 'SURVIVE');

    // 第二次启动（新模块实例 = 模拟新进程读同一份磁盘状态）
    const { route: r2, sent } = await bootPlugin({});   // 不覆盖磁盘，沿用上面的文件
    const g2 = await callApi(r2, 'GET');
    assert.equal(g2.json.state.deferredList.length, 1, '★重启后队列必须还在');
    assert.equal(g2.json.state.deferredList[0].message, 'SURVIVE');
    assert.equal(sent.length, 0, 'GET 不应触发发送');
  });
});
