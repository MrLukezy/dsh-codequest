/**
 * 积分三条收入渠道的回归：成就分 + 每日任务分 + Token 里程分。
 *
 * 约定（不要为了让测试变绿改这里）：
 *   - 里程分是**纯函数**：只由累计 token 推出，向下取整，重算不重复计分；
 *   - 里程单价（TOKENS_PER_POINT）是平衡旋钮，本测试只校验「口径」不校验「手感」，
 *     改单价不该让测试变红；
 *   - 总分永远等于三条之和，等级只读总分。
 *
 * Run: node test/points.test.mjs
 */
import { ACHIEVEMENTS, TOKENS_PER_POINT, tokenPointsFor, evaluate, levelFor } from '../achievements.js';

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

// ── 单价与粒度 ───────────────────────────────────────────────
assert(TOKENS_PER_POINT > 0, 'the unit must be a positive token count');
assert(tokenPointsFor(0) === 0, 'no usage must be no points');
assert(tokenPointsFor(-5) === 0, 'negative usage must be clamped to zero');
assert(tokenPointsFor(Number.NaN) === 0, 'NaN usage must be zero, not NaN points');
assert(tokenPointsFor(TOKENS_PER_POINT - 1) === 0, 'a partial unit must not round up');
assert(tokenPointsFor(TOKENS_PER_POINT) === 1, 'one full unit must be exactly one point');
assert(tokenPointsFor(10 * TOKENS_PER_POINT + 123) === 10, 'the rest must floor, not round');

// 单调：用量涨，分数不许跌；同输入同输出（重扫幂等）。
let previous = 0;
for (const tokens of [1e5, 1e7, 1e8, 1e9, 1e10, 3.2e10, 1e11, 1e12]) {
  const points = tokenPointsFor(tokens);
  assert(points >= previous, `points must not fall: ${tokens} -> ${points}`);
  assert(tokenPointsFor(tokens) === points, 'same tokens must yield the same points');
  previous = points;
}

// ── 并进总分 ─────────────────────────────────────────────────
const metrics = { tokens: 102_134_389_649 / 10, sessions: 341 };
const withoutQuests = evaluate(metrics, {});
const withQuests = evaluate(metrics, {}, Date.now(), { bonusPoints: 30 });

assert(
  withoutQuests.achievementPoints + withoutQuests.bonusPoints + withoutQuests.tokenPoints === withoutQuests.points,
  `total must be the sum of the three channels: ${JSON.stringify({
    points: withoutQuests.points,
    achievement: withoutQuests.achievementPoints,
    quests: withoutQuests.bonusPoints,
    tokens: withoutQuests.tokenPoints,
  })}`,
);
assert(withoutQuests.tokenPoints === tokenPointsFor(metrics.tokens), 'evaluate must reuse tokenPointsFor');
assert(withoutQuests.tokenPoints > 0, 'real usage must actually pay out');
assert(
  withQuests.points - withoutQuests.points === 30,
  `quest points must add on top of the mileage: ${withoutQuests.points} -> ${withQuests.points}`,
);
assert(withQuests.level >= withoutQuests.level, 'more points can never lower the level');

// 距离下一个里程分的 token 差：加上它正好跨过一格。
const unit = withoutQuests.tokenPointsUnit;
assert(unit === TOKENS_PER_POINT, 'the unit must travel with the evaluation for the UI tooltip');
const need = withoutQuests.tokenPointsNeed;
assert(need >= 0 && need < unit, `need must stay inside one unit, got ${need}`);
assert(
  tokenPointsFor(metrics.tokens + need) === withoutQuests.tokenPoints + 1,
  'crossing that gap must yield exactly one more point',
);

// 重算不会翻倍：同一份数据连算两次结果一致（没有累加状态）。
const again = evaluate(metrics, {});
assert(again.points === withoutQuests.points, 're-evaluating must be idempotent');
assert(again.unlocked && Object.keys(again.unlocked).length === Object.keys(withoutQuests.unlocked).length, 'locks stay stable');

// ── 平衡：里程分压不过满图鉴 ─────────────────────────────────
const maxAchievementPoints = ACHIEVEMENTS.reduce((sum, def) => sum + def.points, 0);
const breakEven = maxAchievementPoints * TOKENS_PER_POINT;
assert(
  breakEven >= 1e11,
  `it must take 100B+ tokens to out-earn the whole badge catalog, got ${breakEven}`,
);
assert(
  levelFor(maxAchievementPoints).level < 60,
  'the badge catalog alone must not reach the level cap, otherwise mileage would be pointless',
);

console.log(
  JSON.stringify(
    {
      unit: TOKENS_PER_POINT,
      sample: {
        tokens: metrics.tokens,
        tokenPoints: withoutQuests.tokenPoints,
        achievementPoints: withoutQuests.achievementPoints,
        total: withoutQuests.points,
        level: withoutQuests.level,
      },
      breakEvenTokens: breakEven,
      maxAchievementPoints,
    },
    null,
    2,
  ),
);
console.log('points channel ok');