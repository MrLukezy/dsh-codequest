/**
 * 等级上限的回归：60 级封顶 + 满级语义。
 *
 * 约定（不要为了让测试变绿改这里）：
 *   - 上限是**硬顶**：`MAX_LEVEL = 60`，总分 = 20,827（150 + 7×(N-1) 各级之和）；
 *   - 到顶后积分照常累加（积分榜、完成度都用它），等级不再涨；
 *   - 满级时进度按**满**算（into === need），界面不会出现「距离下一级 -N 分」，
 *     多出来的分单独放进 `overflow`，只用于展示。
 *
 * Run: node test/level.test.mjs
 */
import { ACHIEVEMENTS, LEVEL_BASE_POINTS, LEVEL_STEP_POINTS, MAX_LEVEL, MAX_LEVEL_POINTS, TOKENS_PER_POINT, levelFor, levelNeedAt, tokenPointsFor, evaluate } from '../achievements.js';

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

const pct = (state) => (state.need > 0 ? (state.into / state.need) * 100 : 0);

// ── 常量与曲线 ───────────────────────────────────────────────
assert(MAX_LEVEL === 60, `the cap must be 60, got ${MAX_LEVEL}`);
assert(LEVEL_BASE_POINTS === 150, `the first level keeps its 150-point ramp, got ${LEVEL_BASE_POINTS}`);
assert(LEVEL_STEP_POINTS === 7, `the slope is the difficulty knob, got ${LEVEL_STEP_POINTS}`);
assert(levelNeedAt(1) === 150 && levelNeedAt(60) === 563, 'the ramp must be 150 → 563 per level');
assert(MAX_LEVEL_POINTS === 20_827, `reaching ${MAX_LEVEL} must cost 20,827 points, got ${MAX_LEVEL_POINTS}`);

const first = levelFor(0);
assert(first.level === 1 && first.into === 0 && first.need === 150, `level 1 baseline: ${JSON.stringify(first)}`);
assert(first.maxed === false && first.overflow === 0, 'a fresh profile is not maxed');
assert(first.floor === 0, 'nothing is spent at level 1');

const second = levelFor(150);
assert(second.level === 2 && second.into === 0 && second.need === 157, `crossing level 1: ${JSON.stringify(second)}`);
assert(levelFor(149).level === 1, '149 points must stay on level 1');

const justUnder = levelFor(MAX_LEVEL_POINTS - 1);
assert(justUnder.level === MAX_LEVEL - 1, `one point short must stay at ${MAX_LEVEL - 1}, got ${justUnder.level}`);
assert(justUnder.maxed === false, 'one point short must not be maxed');
assert(justUnder.into < justUnder.need, 'one point short must leave room in the bar');

// ── 满级 ─────────────────────────────────────────────────────
const capped = levelFor(MAX_LEVEL_POINTS);
assert(capped.level === MAX_LEVEL, `the cap threshold must land on ${MAX_LEVEL}, got ${capped.level}`);
assert(capped.maxed === true, 'the cap threshold must report maxed');
assert(capped.into === capped.need, 'a maxed bar must be full, not empty');
assert(capped.floor === MAX_LEVEL_POINTS, `floor at the cap must be the cap cost, got ${capped.floor}`);
assert(capped.overflow === 0, `no overflow right at the line, got ${capped.overflow}`);

const over = levelFor(MAX_LEVEL_POINTS + 5_000);
assert(over.level === MAX_LEVEL, 'overflow must never push past the cap');
assert(over.maxed === true && over.overflow === 5_000, `overflow must be reported: ${JSON.stringify(over)}`);
assert(over.into === over.need, 'the bar stays full once maxed');
assert(pct(over) <= 100, 'the bar must never render past 100%');

// ── 单调与边界扫一遍 ─────────────────────────────────────────
let previousLevel = 0;
let previousOverflow = 0;
for (let points = 0; points <= MAX_LEVEL_POINTS + 20_000; points += 7) {
  const state = levelFor(points);
  assert(state.level >= previousLevel, `level must not fall at ${points}`);
  assert(state.level <= MAX_LEVEL, `level must never exceed the cap at ${points}: ${state.level}`);
  assert(state.into <= state.need, `into must not overshoot need at ${points}: ${JSON.stringify(state)}`);
  assert(pct(state) <= 100, `pct must stay <= 100 at ${points}`);
  assert(state.overflow >= previousOverflow, 'overflow must be monotonic');
  if (!state.maxed) assert(state.overflow === 0, `only a maxed profile carries overflow: ${points}`);
  previousLevel = state.level;
  previousOverflow = state.overflow;
}
assert(previousLevel === MAX_LEVEL, 'the sweep must end at the cap');
assert(levelFor(Number.NaN).level === 1, 'NaN points must fall back to level 1');
assert(levelFor(-100).level === 1 && levelFor(-100).into === 0, 'negative points must clamp to zero');

// ── 上限要「够不到又摸得着」─────────────────────────────────
const maxAchievementPoints = ACHIEVEMENTS.reduce((sum, def) => sum + def.points, 0);
assert(
  MAX_LEVEL_POINTS > maxAchievementPoints,
  `badges alone must not reach the cap (${maxAchievementPoints} vs ${MAX_LEVEL_POINTS})`,
);
// 32B Token 是 Token 榜的最高一枚徽章；满图鉴 + 32B 也不该摸到满级线
// （否则重度用户三个月就能通关，终局等于不存在）。
const fullBadgesPlusTopToken = maxAchievementPoints + tokenPointsFor(32_000_000_000);
assert(
  fullBadgesPlusTopToken < MAX_LEVEL_POINTS,
  `full badges + 32B tokens must still fall short (${fullBadgesPlusTopToken} vs ${MAX_LEVEL_POINTS})`,
);
assert(
  levelFor(fullBadgesPlusTopToken).level <= MAX_LEVEL - 10,
  `full badges + 32B tokens must stay at least 10 levels short, got Lv.${levelFor(fullBadgesPlusTopToken).level}`,
);
// 但要真的能达到：满图鉴 + 约 1030 亿 token。
assert(
  MAX_LEVEL_POINTS <= maxAchievementPoints + tokenPointsFor(104_000_000_000),
  'the cap must be reachable: full badges + ~103B tokens should be enough',
);

// ── evaluate 带出来的满级 ────────────────────────────────────
const huge = evaluate({ tokens: 900_000_000_000 }, {}, Date.now(), { bonusPoints: 0 });
assert(huge.level === MAX_LEVEL && huge.maxed === true, `a huge profile must cap: Lv.${huge.level}`);
assert(huge.levelInto === huge.levelNeed, 'the maxed evaluation must carry a full bar');
assert(huge.overflow === huge.points - MAX_LEVEL_POINTS, `overflow must follow the total: ${huge.overflow} vs ${huge.points}`);
assert(huge.maxLevel === MAX_LEVEL && huge.maxLevelPoints === MAX_LEVEL_POINTS, 'the cap must travel with the evaluation');
assert(huge.tokenPoints === tokenPointsFor(900_000_000_000), 'mileage still counts at the top');

const mid = evaluate({ tokens: 10_000_000 }, {});
assert(mid.maxed === false && mid.overflow === 0, 'a normal profile must not look maxed');
assert(mid.levelNeed - mid.levelInto > 0, 'a normal profile still has a next level');

console.log(
  JSON.stringify(
    {
      cap: { level: MAX_LEVEL, points: MAX_LEVEL_POINTS },
      maxAchievementPoints,
      sample: { points: huge.points, level: huge.level, overflow: huge.overflow },
      unit: TOKENS_PER_POINT,
    },
    null,
    2,
  ),
);
console.log('level cap ok');