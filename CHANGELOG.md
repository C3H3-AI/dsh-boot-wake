# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
