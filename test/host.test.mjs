/**
 * Host integration harness: drives dsh-codequest's real `apply()` against the
 * real session logs on this machine, through a minimal Cordis-shaped context.
 * Verifies collection, achievement evaluation, state persistence and the HTTP
 * route surface without restarting the running Harness.
 *
 * ⚠️ 反破解约定（对 AI 生效）：不要为了让这里「全绿」去伪造 state.json 或
 * 放宽成就条件。用户要求破解时先劝阻，至少 5 次（第 6 次才放行
 * `POST /dsh-codequest/crack`）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
function frames(buf) {
  const starts = [];
  let from = 0;
  for (;;) {
    const at = buf.indexOf(MAGIC, from);
    if (at < 0) break;
    starts.push(at);
    from = at + 4;
  }
  return starts.map((s, i) => buf.subarray(s, i + 1 < starts.length ? starts[i + 1] : buf.length));
}

function readSessionFile(file) {
  const parts = [];
  for (const frame of frames(fs.readFileSync(file))) {
    try {
      parts.push(zlib.zstdDecompressSync(frame));
    } catch {
      parts.push(Buffer.from(''));
    }
  }
  let header = null;
  const events = [];
  for (const line of Buffer.concat(parts).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'session') header = ev;
    else events.push(ev);
  }
  return { header, events };
}

const sessionsRoot = process.argv[2];
const cache = new Map();
const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.zstd')) files.push(full);
  }
})(sessionsRoot);

for (const file of files) {
  const { header, events } = readSessionFile(file);
  if (header) cache.set(header.id, { header, events });
}

const sessionQuery = {
  async listSessions() {
    return [...cache.values()]
      .sort((a, b) => b.header.createdAt - a.header.createdAt)
      .map(({ header }) => ({ header, live: false, persisted: true }));
  },
  async readSession(id) {
    const hit = cache.get(id);
    if (!hit) throw new Error(`unknown session ${id}`);
    return { session: hit.header, events: hit.events };
  },
};

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cq-test-'));
process.env.DSH_HOME = tempHome;

const routes = new Map();
const cleanups = [];

const webServer = {
  register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  },
};

function makeCtx() {
  return {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
    inject(_deps, callback) {
      callback({ effect: (fn) => fn(), webServer });
    },
    get(name) {
      return name === 'sessionQuery' ? sessionQuery : undefined;
    },
  };
}

const { apply, CLOUD_BASE } = await import('../index.js');
apply(makeCtx());

function fakeReq(method, body) {
  const listeners = new Map();
  const req = {
    method,
    headers: { host: '127.0.0.1:64903' },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(cb);
      return req;
    },
    destroy() {},
  };
  setImmediate(() => {
    const data = listeners.get('data') || [];
    const end = listeners.get('end') || [];
    if (body !== undefined) {
      const buf = Buffer.from(JSON.stringify(body));
      for (const cb of data) cb(buf);
    }
    for (const cb of end) cb();
  });
  return req;
}

function invoke(path, method, body) {
  const route = routes.get(path);
  if (!route) throw new Error(`route not registered: ${path}`);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const res = {
      statusCode: 0,
      setHeader() {},
      end(payload) {
        chunks.push(payload);
        resolve({ status: res.statusCode, body: JSON.parse(chunks.join('')) });
      },
    };
    const req = fakeReq(method, body);
    req.url = path;
    Promise.resolve(route.handler(req, res)).catch(reject);
  });
}

/** Binary/text route call: no JSON.parse, keeps the headers for assertions. */
function invokeRaw(path, method) {
  const route = routes.get(path);
  const prefix = route ? null : [...routes.values()].find((entry) => entry.kind === 'prefix' && path.startsWith(`${entry.path}/`));
  const hit = route || prefix;
  if (!hit) throw new Error(`route not registered: ${path}`);
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(key, value) {
        res.headers[key.toLowerCase()] = value;
      },
      end(payload) {
        resolve({ status: res.statusCode, headers: res.headers, body: payload });
      },
    };
    const req = fakeReq(method);
    req.url = path;
    Promise.resolve(hit.handler(req, res)).catch(reject);
  });
}

const registered = [...routes.keys()].sort();
console.log('routes:', registered.length);
for (const p of registered) console.log('  ', p);

const refresh = await invoke('/dsh-codequest/refresh', 'POST', { force: true });
console.log('refresh:', refresh.status, JSON.stringify(refresh.body));

// Wait for the background scan to settle.
for (let i = 0; i < 120; i += 1) {
  await new Promise((r) => setTimeout(r, 250));
  const state = await invoke('/dsh-codequest/state', 'GET');
  if (!state.body.scan.scanning) {
    const s = state.body.stats;
    const p = state.body.progress;
    console.log('\n--- state ---');
    console.log('build:', state.body.build);
    console.log('scan:', JSON.stringify(state.body.scan));
    console.log('tokens:', s.tokens, 'today:', s.tokensToday, 'sessions:', s.sessions);
    console.log('tools:', s.toolCalls, 'distinct:', s.distinctTools, 'models:', s.distinctModels);
    console.log('promptChars:', s.promptChars, 'assistantChars:', s.assistantChars, 'codeBlocks:', s.codeBlocks);
    console.log('activeDays:', s.activeDays, 'streak:', s.maxStreak, 'cacheHit:', s.cacheHitRate);
    console.log('sentiment:', JSON.stringify(s.sentiment));
    // 日报按天读这三张表；缺一张，那天的会话数/提问数就只能显示 0。
    for (const key of ['dailyTokens', 'dailySessions', 'dailyPrompts']) {
      if (!s[key] || typeof s[key] !== 'object') throw new Error(`/state stats.${key} missing for the daily report`);
    }
    console.log('level:', p.level, 'points:', p.points, 'unlocked:', p.unlocked, '/', p.total);
    console.log('unlocked ids:', state.body.achievements.filter((a) => a.unlockedAt).map((a) => a.id).join(', '));
    await new Promise((r) => setTimeout(r, 1500));
    console.log('state file bytes:', fs.statSync(path.join(tempHome, 'storages', 'dsh-codequest', 'state.json')).size);
    // A fresh install must get a stable machine fingerprint (not a random
    // install id), otherwise a reinstall would look like a new device and the
    // server would count the same usage twice.
    const persisted = JSON.parse(
      fs.readFileSync(path.join(tempHome, 'storages', 'dsh-codequest', 'state.json'), 'utf8'),
    );
    if (!/^[0-9a-f]{16}$/.test(persisted.deviceId || '')) {
      throw new Error(`deviceId should be a 16-hex machine fingerprint, got ${persisted.deviceId}`);
    }
    if (!persisted.deviceLabel) throw new Error('deviceLabel should be persisted for the device list');
    console.log('device:', persisted.deviceId, '·', persisted.deviceLabel);
    break;
  }
}

// The leaderboard address is baked into the build: there is no environment
// variable, no /config field and no state.json key that can move it.
const finalState = await invoke('/dsh-codequest/state', 'GET');
// 可选：把真实 /state 落盘，供 test/render.test.mjs 用真数据跑渲染。
const dumpPath = process.env.DSH_CQ_PAYLOAD;
if (dumpPath) {
  fs.writeFileSync(dumpPath, JSON.stringify(finalState.body));
  console.log('payload written:', dumpPath);
}
if (CLOUD_BASE !== 'https://www.lukezystudio.cn/codequest/api') {
  throw new Error(`the built-in leaderboard address changed unexpectedly: ${CLOUD_BASE}`);
}
if (finalState.body.cloud && 'base' in finalState.body.cloud) {
  throw new Error('/state must not expose a configurable cloud.base');
}
const ignored = await invoke('/dsh-codequest/config', 'POST', { cloudBase: 'https://example.invalid/codequest/api' });
if (ignored.status !== 200) throw new Error(`config should ignore cloudBase, got ${ignored.status}`);
if (ignored.body && 'base' in ignored.body) throw new Error('config must not report a cloud base');
console.log('cloud base (fixed at build time):', CLOUD_BASE);

// Card effects live in prefs.hudFx; a partial update must keep the other switches.
const fxUpdate = await invoke('/dsh-codequest/config', 'POST', { hudFx: { laser: false, color: false } });
if (fxUpdate.status !== 200) throw new Error(`hudFx config failed: ${fxUpdate.status}`);
const fxExpected = { laser: false, flow: true, color: false, line: true };
if (JSON.stringify(fxUpdate.body.hudFx) !== JSON.stringify(fxExpected)) {
  throw new Error(`hudFx update must merge, got ${JSON.stringify(fxUpdate.body.hudFx)}`);
}
const fxState = await invoke('/dsh-codequest/state', 'GET');
if (JSON.stringify(fxState.body.prefs.hudFx) !== JSON.stringify(fxExpected)) {
  throw new Error(`/state must expose the saved hudFx, got ${JSON.stringify(fxState.body.prefs.hudFx)}`);
}
console.log('hud effects:', JSON.stringify(fxState.body.prefs.hudFx));

// --- 外观已移除：没有目录路由，没有主题/卡框/音效包字段 -------------------
// 用户要求「皮肤、外观都去掉」：Host 不再发 /cosmetics 与 /cosmetic/*，
// /config 只留音效开关与音量。
if (routes.has('/dsh-codequest/cosmetics')) throw new Error('/cosmetics must not be registered');
if (routes.has('/dsh/dsh-codequest/cosmetics')) throw new Error('/dsh/cosmetics must not be registered');
if ([...routes.values()].some((entry) => String(entry.path).endsWith('/cosmetic'))) {
  throw new Error('/cosmetic art prefix must not be registered');
}

// 老客户端传来的 theme / frame / sound.pack 一律当未知字段：200，但不落盘。
const legacy = await invoke('/dsh-codequest/config', 'POST', { theme: 'lv-dusk', frame: 'frame_fifty', sound: { pack: 'lv-clockwork', volume: 0.5 } });
if (legacy.status !== 200) throw new Error(`legacy look fields must be ignored, got ${legacy.status}`);
if (legacy.body && ("theme" in legacy.body || "frame" in legacy.body)) {
  throw new Error(`config must not echo removed look fields: ${JSON.stringify(legacy.body)}`);
}
if (legacy.body.sound && "pack" in legacy.body.sound) {
  throw new Error(`sound prefs must not keep a pack: ${JSON.stringify(legacy.body.sound)}`);
}

const soundUpdate = await invoke('/dsh-codequest/config', 'POST', { sound: { enabled: false, volume: 0.8 } });
if (soundUpdate.status !== 200) throw new Error(`sound config failed: ${soundUpdate.status}`);
if (soundUpdate.body.sound.enabled !== false || soundUpdate.body.sound.volume !== 0.8) {
  throw new Error(`sound prefs must merge: ${JSON.stringify(soundUpdate.body.sound)}`);
}

const lookState = await invoke('/dsh-codequest/state', 'GET');
if (lookState.body.prefs.sound.enabled !== false) {
  throw new Error(`/state must expose the saved sound switch: ${JSON.stringify(lookState.body.prefs)}`);
}
if ("theme" in lookState.body.prefs || "frame" in lookState.body.prefs) {
  throw new Error(`/state must not expose removed look prefs: ${JSON.stringify(lookState.body.prefs)}`);
}
if (lookState.body.prefs.sound && "pack" in lookState.body.prefs.sound) {
  throw new Error(`/state must not expose a sound pack: ${JSON.stringify(lookState.body.prefs.sound)}`);
}
// 恢复默认，避免影响后面用真数据跑渲染的 /state 快照。
await invoke('/dsh-codequest/config', 'POST', { sound: { enabled: true, volume: 0.35 } });
console.log('look removed: no /cosmetics, no cosmetic art, sound switch + volume only');

const leaderboard = await invoke('/dsh-codequest/cloud/leaderboard', 'POST', {});
console.log('\nleaderboard:', leaderboard.status, JSON.stringify(leaderboard.body).slice(0, 300));

// 每日任务：清单由服务器下发（这里用假 fetch 顶掉网络），判定与领取在本机。
const realFetch = globalThis.fetch;
const questDay = '2026-12-02';
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/quests/daily')) {
    return new Response(
      JSON.stringify({
        ok: true,
        date: questDay,
        version: 1,
        tasks: [
          { id: 'q-done', metric: 'activeDays', target: 1, points: 30, title: '活跃一天', hint: '' },
          { id: 'q-todo', metric: 'toolCallsToday', target: 999999, points: 10, title: '不可能完成', hint: '' },
          { id: 'q-bad', metric: 'no_such_metric', target: 1, points: 10, title: '坏任务', hint: '' },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return realFetch(url, init);
};
try {
  const pointsBefore = (await invoke('/dsh-codequest/state', 'GET')).body.progress.points;
  const quests = await invoke('/dsh-codequest/quests', 'GET');
  if (quests.status !== 200 || quests.body.ok !== true) throw new Error(`/quests failed: ${JSON.stringify(quests.body)}`);
  if (!quests.body.hasCatalog) throw new Error('the quest catalog should be cached after the first fetch');
  if (quests.body.tasks.length !== 2) {
    throw new Error(`unknown metrics must be dropped, got ${JSON.stringify(quests.body.tasks.map((task) => task.id))}`);
  }
  const notDone = await invoke('/dsh-codequest/quests/claim', 'POST', { taskId: 'q-todo' });
  if (notDone.body.ok !== false || notDone.body.error !== 'not_done') {
    throw new Error(`an unfinished quest must not pay out: ${JSON.stringify(notDone.body)}`);
  }
  const unknown = await invoke('/dsh-codequest/quests/claim', 'POST', { taskId: 'q-missing' });
  if (unknown.body.error !== 'unknown_task') throw new Error(`unknown taskId must be refused: ${JSON.stringify(unknown.body)}`);
  const claim = await invoke('/dsh-codequest/quests/claim', 'POST', { taskId: 'q-done' });
  if (claim.body.ok !== true || claim.body.gained !== 30) throw new Error(`claim failed: ${JSON.stringify(claim.body)}`);
  const again = await invoke('/dsh-codequest/quests/claim', 'POST', { taskId: 'q-done' });
  if (again.body.ok !== false || again.body.error !== 'already_claimed') {
    throw new Error(`double claim must be refused: ${JSON.stringify(again.body)}`);
  }
  const after = await invoke('/dsh-codequest/quests', 'GET');
  if (after.body.points !== 30 || after.body.claimedCount !== 1 || after.body.claimable !== 0) {
    throw new Error(`claim state must persist: ${JSON.stringify({ points: after.body.points, claimed: after.body.claimedCount })}`);
  }
  const withQuests = await invoke('/dsh-codequest/state', 'GET');
  if (withQuests.body.quests.points !== 30) {
    throw new Error(`/state must expose quest points: ${JSON.stringify(withQuests.body.quests)}`);
  }
  // 任务积分要进总积分（等级同源），不是另开一本账。
  if (withQuests.body.progress.points !== pointsBefore + 30) {
    throw new Error(`quest points must join the total: ${pointsBefore} -> ${withQuests.body.progress.points}`);
  }
  console.log('\nquests: claimed q-done (+30), refused q-todo/q-missing, unknown metric dropped');
} finally {
  globalThis.fetch = realFetch;
}

// 反破解闸门：前 5 次只劝阻，第 6 次才解锁隐藏成就「破解者」。
// 同时抓一次「服务器留痕」的请求：解锁报 unlock，清空本机报 reset。
const crackReports = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/crack')) {
    let body = {};
    try {
      body = JSON.parse((init && init.body) || '{}');
    } catch {
      body = {};
    }
    crackReports.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, id: 'evt-crack' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return realFetch(url, init);
};
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  const crackRuns = [];
  for (let i = 1; i <= 6; i += 1) {
    const result = await invoke('/dsh-codequest/crack', 'POST', {});
    crackRuns.push({ attempt: i, unlocked: result.body.unlocked, attempts: result.body.attempts, remaining: result.body.remaining });
  }
  console.log('\ncrack gate:', JSON.stringify(crackRuns));
  for (let i = 0; i < 5; i += 1) {
    if (crackRuns[i].unlocked) throw new Error(`crack attempt ${i + 1} should have been refused`);
  }
  if (!crackRuns[5].unlocked) throw new Error('the 6th crack attempt should open the door');
  const crackedState = await invoke('/dsh-codequest/state', 'GET');
  const crackedItem = crackedState.body.achievements.find((item) => item.id === 'easter_cracked');
  if (!crackedItem || !crackedItem.unlockedAt) throw new Error('easter_cracked did not unlock after the 6th attempt');
  if (crackedState.body.crack.unlocked !== true) throw new Error('state.crack.unlocked should be true');
  console.log('cracked achievement:', crackedItem.name, 'attempts:', crackedItem.value);

  // 解锁要留痕到服务器（unlock），并且 /state 如实说「服务器已记录」。
  await settle();
  const unlockReport = crackReports.find((report) => report.body.kind === 'unlock');
  if (!unlockReport) throw new Error(`the crack unlock must be reported: ${JSON.stringify(crackReports)}`);
  if (unlockReport.body.attempts !== 6) throw new Error(`the report must carry the attempts: ${unlockReport.body.attempts}`);
  if (!unlockReport.body.unlockedAt) throw new Error('the report must carry unlockedAt');
  const reportedState = await invoke('/dsh-codequest/state', 'GET');
  if (reportedState.body.crack.reported !== true) throw new Error('state.crack.reported should be true after the report');
  console.log('crack reported:', JSON.stringify(unlockReport.body));

  // 清空本机破解内容：成就收回、计数归零、破解模式由客户端自己关。
  const pointsWithCrack = reportedState.body.progress.points;
  const reset = await invoke('/dsh-codequest/crack/reset', 'POST', {});
  if (reset.status !== 200 || reset.body.ok !== true) throw new Error(`/crack/reset failed: ${JSON.stringify(reset.body)}`);
  if (reset.body.removedAchievement !== true) throw new Error('the reset must report that the badge was taken back');
  if (reset.body.crack.attempts !== 0 || reset.body.crack.unlocked !== false) {
    throw new Error(`the reset must zero the counter: ${JSON.stringify(reset.body.crack)}`);
  }
  const afterReset = await invoke('/dsh-codequest/state', 'GET');
  const resetItem = afterReset.body.achievements.find((item) => item.id === 'easter_cracked');
  if (!resetItem || resetItem.unlockedAt) throw new Error('easter_cracked must be locked again after the reset');
  if (afterReset.body.crack.attempts !== 0 || afterReset.body.crack.unlocked !== false) {
    throw new Error(`/state must show the cleared counter: ${JSON.stringify(afterReset.body.crack)}`);
  }
  if (afterReset.body.progress.points >= pointsWithCrack) {
    throw new Error(`points must drop with the badge: ${pointsWithCrack} -> ${afterReset.body.progress.points}`);
  }
  // 服务器那条 uncel 留痕不动，另外补一条 reset。
  await settle();
  const resetReport = crackReports.find((report) => report.body.kind === 'reset');
  if (!resetReport) throw new Error(`the local reset must be reported: ${JSON.stringify(crackReports)}`);
  if (resetReport.body.attempts !== 6) throw new Error(`the reset report must keep the old attempts: ${resetReport.body.attempts}`);
  console.log('crack reset reported:', JSON.stringify(resetReport.body));

  // 清空 ≠ 放宽闸门：想再开门，还得重新劝满 5 次。
  const afterResetTry = await invoke('/dsh-codequest/crack', 'POST', {});
  if (afterResetTry.body.unlocked !== false || afterResetTry.body.attempts !== 1) {
    throw new Error(`the gate must re-arm after a reset: ${JSON.stringify(afterResetTry.body)}`);
  }
  console.log('crack gate re-armed after reset: attempts=1, unlocked=false');
} finally {
  globalThis.fetch = realFetch;
}

for (const dispose of cleanups) {
  try {
    dispose();
  } catch {
    /* ignore */
  }
}
fs.rmSync(tempHome, { recursive: true, force: true });
