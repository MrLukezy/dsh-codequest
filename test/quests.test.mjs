/**
 * 每日任务：判定层 + 折叠口径的回归。
 *
 * 约定（不要为了让测试变绿改这里）：
 *   - 任务**由服务器下发**，客户端只报「我要领这条」，完成与否由本地重算；
 *   - 服务器字段一律不可信：未知指标、0 或负数目标、离谱分数全部丢掉；
 *   - 只做每日任务：指标全部是「今天」，只有 streak / activeDays 这类
 *     保持型任务读全局量。
 *
 * Run: node test/quests.test.mjs
 */
import { foldSession, aggregate, FOLD_VERSION } from '../scan.js';
import { dayKeyOf, judgeQuests, questValues, sanitizeCatalog, QUEST_METRIC_KEYS } from '../quests.js';

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

const now = Date.now();
const today = dayKeyOf(now);

/** 一条今天的会话：2 次工具调用、1 段代码、1 个真人问题、1 个回合。 */
const events = [
  { type: 'turn/start', time: now, data: {} },
  { type: 'user/message', time: now, data: { content: [{ type: 'text', text: '帮我改一下这个文件' }], source: { kind: 'user' } } },
  { type: 'request/header', time: now, data: { header: { config: { model: 'm', provider: 'p' } } } },
  { type: 'tool/call', time: now, data: { name: 'edit', arguments: { path: 'a.cs' } } },
  { type: 'tool/call', time: now, data: { name: 'grep', arguments: { pattern: 'x' } } },
  {
    type: 'assistant/message',
    time: now,
    data: {
      message: { content: [{ type: 'text', text: '好\n```js\nconst a = 1;\n```\n' }], source: { kind: 'model', model: 'm' } },
    },
  },
];

const fold = foldSession({ id: 'q1', createdAt: now }, events);
const metrics = aggregate({ q1: { fold } });
const today$ = metrics.today;
assert(today$.key === today, `metrics.today must be keyed by today, got ${today$.key}`);
assert(today$.toolCalls === 2, `today.toolCalls must count today's calls, got ${today$.toolCalls}`);
assert(today$.distinctTools === 2, `today.distinctTools must be distinct, got ${today$.distinctTools}`);
assert(today$.edits === 1, `today.edits must count edit + write, got ${today$.edits}`);
assert(today$.searches === 1, `today.searches must count grep + glob, got ${today$.searches}`);
assert(today$.codeBlocks === 1, `today.codeBlocks must count fenced blocks, got ${today$.codeBlocks}`);
assert(today$.prompts === 1, `today.prompts must count human prompts, got ${today$.prompts}`);
assert(today$.turns === 1, `today.turns must count turns, got ${today$.turns}`);
assert(FOLD_VERSION >= 7, 'per-day counters change the fold shape, so FOLD_VERSION must move');

// ---- 服务器字段当不可信输入 ----
const dirty = {
  date: today,
  version: 1,
  tasks: [
    { id: 'ok', metric: 'toolCallsToday', target: 2, points: 20, title: 'A', hint: '' },
    { id: 'unknown', metric: 'rm -rf', target: 1, points: 20 },
    { id: 'zero', metric: 'editsToday', target: 0, points: 20 },
    { id: 'huge', metric: 'readsToday', target: 1, points: 99999 },
    { id: 'ok', metric: 'editsToday', target: 1, points: 20 },
    { id: 'neg', metric: 'promptsToday', target: -5, points: 20 },
  ],
};
const catalog = sanitizeCatalog(dirty, today);
assert(catalog.tasks.length === 2, `dirty catalog must keep 2 tasks, got ${catalog.tasks.length}`);
assert(!catalog.tasks.some((task) => task.metric === 'rm -rf'), 'unknown metrics must be dropped');
assert(catalog.tasks.every((task) => task.target > 0), 'non-positive targets must be dropped');
const huge = (dirty.tasks.find((task) => task.id === 'huge') || {}).points;
assert(huge === 99999, 'the raw points must stay untouched in the fixture');
assert(catalog.tasks.every((task) => task.points <= 200), 'points must be clamped');

// ---- 判定 ----
const judged = judgeQuests(catalog, metrics, {});
assert(judged.tasks[0].done === true, 'toolCallsToday 2/2 must be done');
assert(judged.tasks[0].claimed === false, 'nothing claimed yet');
assert(judged.claimable === 1, `one task must be claimable, got ${judged.claimable}`);
const claimed = judgeQuests(catalog, metrics, { ok: now });
assert(claimed.claimable === 0 && claimed.claimedCount === 1, 'claiming must remove it from claimable');
assert(claimed.earnedPoints === claimed.tasks[0].points, 'earned points must follow claims');

// ---- 指标表就是判定口径：服务器只能点名这些 ----
const values = questValues(metrics);
assert(QUEST_METRIC_KEYS.every((key) => typeof values[key] === 'number'), 'every metric must resolve to a number');
assert(values.toolCallsToday === 2, `toolCallsToday must be 2, got ${values.toolCallsToday}`);
assert(values.streak === metrics.maxStreak && values.activeDays === metrics.activeDays, 'streak/activeDays come from the global aggregate');
assert(metrics.maxStreak === 1 && metrics.activeDays === 1, 'one session day must be a streak of 1');

console.log('daily quests: %d metrics · %d tasks kept from a dirty catalog', QUEST_METRIC_KEYS.length, catalog.tasks.length);