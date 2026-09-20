# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.1] - 2026-09-20

### Added
- **重启唤醒冷却**（`rebootCooldownMs`，默认 10 分钟）。
  同一目标在冷却期内不重复发重启唤醒。

### Why
实测发现：一天内连续重启时，同一 agent 被唤醒 5 次以上
（08:33 / 08:37 / 08:39 ...）。原因是去重只靠 `bootPid !== myPid`，
而每次重启 PID 必然变化 → 恒成立。
而那个 agent 的待办是空的，每次被唤醒只会回一句"无需处理"，
纯粹消耗 token。

### Notes
- 每个目标可单独配置 `rebootCooldownMs`；设为 0 可关闭冷却。
- 新增 state 字段 `marks.<id>.lastRebootAt`（ISO 时间戳）。
- 仅影响**重启唤醒**；每日签到（daily）不受影响。

## [0.5.0] - 2026-09-20

### Added
- **`{dayType}` template variable**: renders `交易日` on weekdays and
  `休市日` on weekends, so a single configured message stops asserting
  something false. Optional rule argument overrides either label:
  `renderTemplate(text, now, { weekend: '周末' })`.

  Deliberately does **not** ship a holiday calendar — that would couple a
  general-purpose plugin to market data and need yearly maintenance.
  Callers needing holiday precision pass their own rule.

### Fixed
- The daily message said `📅 新交易日` on a Saturday (observed in real
  history: `2026-09-19T16:00:38`), which is false — A-shares are closed.

## [0.4.0] - 2026-09-19

### Added
- **Quiet hours (免打扰)** per target: `quiet: { enabled, from, to, mode }`.
  - `mode: "defer"` holds the wake in a persisted queue and replays it once the
    window ends (replayed messages are prefixed with `⏳【免打扰顺延】`).
  - `mode: "skip"` drops the wake entirely and consumes the day's wake duty.
  - Cross-midnight windows (e.g. `23:00 → 08:00`) are handled correctly, and all
    comparisons use **local** time.
  - **New targets default to `enabled: true`, `23:00 → 08:00`, `mode: "defer"`**
    (protects the user without requiring configuration).
  - **Existing targets without a `quiet` field are treated as disabled**, so
    upgrading does not change current behaviour.
- `nextWake` in `GET /api/boot-wake` — `{ reason, at, quietUntil }`, so the UI can
  show "quiet until 08:00" instead of leaving the user guessing.
- Settings UI: a per-target quiet block with `<input type="time">` pickers, a
  mode radio pair, a status banner, and updates sent via
  `POST /api/boot-wake {"action":"update","target":{id,quiet}}`.
- `POST /api/boot-wake {"action":"flush-deferred"}` to replay the deferred queue
  immediately.
- 98 new tests (`test/quiet.test.js`, `test/integration.test.js`) covering
  cross-midnight logic, defer/skip, defaults, persistence round-trips, the HTTP
  API, and backward compatibility. Total: **194 passing**.

### Fixed
- `createScheduler` used `ctx.setTimeout`/`setInterval` handles with
  `clearInterval`, but cordis's timer service returns **dispose functions**, so
  the old interval was never actually cleared (a leak). The scheduler now
  supports both the cordis (`timer.interval`/`timer.timeout`) and native APIs.
- Quiet-window release is decided by "is the target quiet *now*", not by the
  stored release timestamp — otherwise disabling quiet hours (or shortening the
  window) left queued messages stuck forever.

## [0.2.0] - 2026-09-19

### Fixed
- **Duplicate wake on restart day**: after a reboot wake succeeded, the same
  target would receive a second `dailyMessage` ~45s later. Now a successful
  reboot wake also stamps `dailyDay`, so the day's "wake-up duty" is considered
  fulfilled. (This was a pre-existing behaviour, not a regression.)
- **Concurrent `state.json` writes**: multiple timers (45/90/180s + heartbeat)
  could race, producing `ENOENT: rename 'state.json.tmp' -> 'state.json'`.
  Writes are now serialised through a lock, use a unique temp name, and retry.
- **`heartbeatMs` from config was ignored** on startup — a user-set interval was
  only applied after an API call and lost on reload.
- **Empty message strings** were injected as blank messages (`??` does not catch
  `""`). Now trimmed and falling back to the default text.
- **`add` / `update` lacked validation** — a malformed `sessionId` could be
  stored and then fail silently forever. Now rejected with HTTP 400.

### Added
- `lib/core.js`: pure logic layer (decision, debounce, validation, write lock,
  scheduler) with no DSH coupling, so it can be unit-tested directly.
- **71 unit tests** (`node:test`, zero dependencies) covering config I/O,
  debounce, PID-change detection, message fallback, failure handling and the
  concurrency lock.
- `LICENSE` (MIT), `CHANGELOG.md`, `.gitignore`.

### Changed
- `lib/index.js` is now a thin assembly layer that wires `core.js` to the DSH
  runtime. External behaviour is unchanged (verified by a 20,000-scenario
  differential test against the previous implementation).

## [0.1.0] - 2026-09-18

### Added
- Initial release: per-target reboot wake and daily check-in, configuration file
  (`~/.dsh/boot-wake/config.json`), settings UI, and HTTP API under
  `/api/boot-wake`.
