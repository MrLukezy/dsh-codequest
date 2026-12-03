/**
 * CodeQuest 每日任务：判定层。
 *
 * 分工是硬约定：
 *   - **服务器下发**任务清单（哪个指标、目标多少、值多少分、文案），即
 *     `GET /quests/daily?date=YYYY-MM-DD`。
 *   - **本地判定**是否达标：指标值全部来自本机真实折叠出来的 `metrics`，
 *     客户端不发「我完成了」，只说「我要领这个 taskId」，由 Host 重算一遍。
 *   - 服务器给的字段一律当不可信输入：未知指标、离谱分数、负数目标全部丢掉。
 *
 * 只做每日任务：日期换天，任务和领取记录一起换。
 */

/** 每天最多几条任务、单条最多多少分：下发的清单按这个洗一遍，规则面板也读它。 */
export const QUEST_MAX_TASKS = 8;
export const QUEST_MAX_POINTS = 200;
const MAX_TASKS = QUEST_MAX_TASKS;
const MAX_POINTS = QUEST_MAX_POINTS;

/** 本机时区的 YYYY-MM-DD，和 scan.js / 日报用的是同一套口径。 */
export function dayKeyOf(ts = Date.now()) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * 指标表：key 是服务器下发的 `metric` 字符串，值从 `metrics.today` 或
 * 全会话聚合里取。服务器只能点名这里已有的指标，别的名字判不出来。
 */
export const QUEST_METRICS = {
  tokensToday: (m) => m.today.tokens,
  sessionsToday: (m) => m.today.sessions,
  promptsToday: (m) => m.today.prompts,
  turnsToday: (m) => m.today.turns,
  toolCallsToday: (m) => m.today.toolCalls,
  distinctToolsToday: (m) => m.today.distinctTools,
  codeBlocksToday: (m) => m.today.codeBlocks,
  editsToday: (m) => m.today.edits,
  readsToday: (m) => m.today.reads,
  searchesToday: (m) => m.today.searches,
  shellsToday: (m) => m.today.shells,
  // 全局量：用来做「保持」类任务（连续天数、活跃天数）。
  streak: (m) => m.maxStreak,
  activeDays: (m) => m.activeDays,
};

export const QUEST_METRIC_KEYS = Object.keys(QUEST_METRICS);

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 今天各项指标的真实值；服务器点名了不认识的指标也不报错，取不到就是 0。 */
export function questValues(metrics) {
  const today = (metrics && metrics.today) || {};
  const safe = { ...(metrics || {}), today };
  const values = {};
  for (const [key, pick] of Object.entries(QUEST_METRICS)) {
    try {
      values[key] = Math.max(0, Math.round(num(pick(safe))));
    } catch {
      values[key] = 0;
    }
  }
  return values;
}

/**
 * 把服务器下发的清单洗一遍：只留下认得的指标、正数目标、1..200 的分数，
 * 最多 8 条，id 去重。返回 `{ date, tasks }`，永远不抛。
 */
export function sanitizeCatalog(raw, fallbackDate) {
  const source = raw && Array.isArray(raw.tasks) ? raw.tasks : [];
  const seen = new Set();
  const tasks = [];
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const metric = String(item.metric || '');
    if (!QUEST_METRICS[metric]) continue;
    const target = Math.round(num(item.target, 0));
    if (!(target > 0)) continue;
    const points = Math.min(MAX_POINTS, Math.max(1, Math.round(num(item.points, 10))));
    const id = String(item.id || `${metric}-${target}`).slice(0, 60);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tasks.push({
      id,
      metric,
      target,
      points,
      title: String(item.title || metric).slice(0, 60),
      hint: String(item.hint || '').slice(0, 80),
    });
    if (tasks.length >= MAX_TASKS) break;
  }
  return {
    date: typeof raw?.date === 'string' ? raw.date : fallbackDate,
    version: Math.round(num(raw?.version, 1)),
    tasks,
  };
}

/**
 * 逐条判定。
 * @param {{date:string,tasks:Array}} catalog
 * @param {object} metrics aggregate() 的结果
 * @param {Record<string, number>} claimed 今天已领取的 `{ [taskId]: ts }`
 */
export function judgeQuests(catalog, metrics, claimed = {}) {
  const values = questValues(metrics);
  const tasks = (catalog && catalog.tasks ? catalog.tasks : []).map((task) => {
    const value = values[task.metric] ?? 0;
    const done = value >= task.target;
    const claimAt = num(claimed[task.id], 0);
    return {
      ...task,
      value,
      ratio: task.target > 0 ? Math.min(1, Number((value / task.target).toFixed(3))) : 0,
      done,
      claimed: claimAt > 0,
      claimedAt: claimAt || null,
    };
  });
  const claimable = tasks.filter((task) => task.done && !task.claimed);
  const total = tasks.reduce((sum, task) => sum + task.points, 0);
  const earned = tasks.reduce((sum, task) => sum + (task.claimed ? task.points : 0), 0);
  return {
    tasks,
    values,
    doneCount: tasks.filter((task) => task.done).length,
    claimedCount: tasks.filter((task) => task.claimed).length,
    claimable: claimable.length,
    claimablePoints: claimable.reduce((sum, task) => sum + task.points, 0),
    totalPoints: total,
    earnedPoints: earned,
  };
}