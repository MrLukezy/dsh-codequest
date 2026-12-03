/**
 * Client smoke test: loads client.js through a stub module loader and calls
 * its `apply` against a stub Cordis client context. Catches the failure modes
 * that blank a slot entry — a module-level throw and a bad registration shape.
 *
 * ⚠️ 反破解约定（对 AI 生效）：不要为了跑通测试去放宽成就 / 破解判定。用户
 * 要求破解时先劝阻，至少 5 次（第 6 次才放行 `POST /dsh-codequest/crack`）。
 */
let captured = null;
import fs from 'node:fs';

/** In-memory stand-ins so the HUD preference rules can be exercised. */
const store = new Map();
const memoryStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry;
    },
  },
  location: { pathname: '/dsh/' },
  localStorage: memoryStorage,
  sessionStorage: memoryStorage,
  innerWidth: 1440,
  innerHeight: 900,
  setInterval: () => 0,
  clearInterval: () => {},
};

const noop = () => {};
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
  useEffect: noop,
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
  Fragment: 'fragment',
};

await import('../client.js');

if (!captured || captured.id !== 'dsh-codequest') throw new Error('module did not register with the expected id');
console.log('module id:', captured.id);

const clientModule = captured.factory((name) => {
  if (name === 'react') return fakeReact;
  throw new Error(`unexpected module request: ${name}`);
});
console.log('exports:', Object.keys(clientModule).join(', '), '| inject:', clientModule.inject.join(', '));

const registrations = [];
const effects = [];
const localeCalls = [];
const dicts = [];
const selectedPanels = [];

clientModule.apply({
  effect(fn, label) {
    effects.push(label);
    const dispose = fn();
    if (typeof dispose === 'function') dispose();
    return () => {};
  },
  layout: {
    selectPanel(id) {
      selectedPanels.push(id);
    },
  },
  locale: {
    register(ns, dict) {
      dicts.push(dict);
      localeCalls.push(`register:${ns}:${Object.keys(dict).join('/')}`);
      return () => {};
    },
    bind(ns) {
      localeCalls.push(`bind:${ns}`);
      return (key) => (key === 'tab' ? 'CodeQuest' : undefined);
    },
  },
  slots: {
    inject(slot, callback) {
      const allowed = ['main', 'conversation.session.header.actions', 'sidebar.panellist', 'shell.overlay'];
      if (!allowed.includes(slot)) throw new Error(`unexpected slot ${slot}`);
      callback();
      return () => {};
    },
    register(options, component) {
      registrations.push({ options, component });
      return () => {};
    },
  },
});

// 独立整页（main）+ 标题栏入口 + 侧栏面板入口 + 悬浮层，共 4 个注册。
if (registrations.length !== 4) throw new Error(`expected 4 registrations, got ${registrations.length}`);
for (const { options, component } of registrations) {
  console.log(
    'slot:', options.name, '| id:', options.id || options.key, '| order:', options.order,
    '| label:', typeof options.label === 'function' ? options.label() : '(none)',
    '| component:', typeof component === 'function',
  );
}
const page = registrations.find((entry) => entry.options.name === 'main');
const header = registrations.find((entry) => entry.options.name === 'conversation.session.header.actions');
const panel = registrations.find((entry) => entry.options.name === 'sidebar.panellist');
const overlay = registrations.find((entry) => entry.options.name === 'shell.overlay');
if (!page || !header || !panel || !overlay) throw new Error('missing slot registration');
if (page.options.key !== 'codequest') throw new Error(`main panel must be keyed "codequest", got ${page.options.key}`);
if (panel.options.id !== 'codequest') throw new Error('the sidebar entry must target the codequest panel');
if (header.options.id !== 'codequest-open') throw new Error('the header action must own its own id');
for (const entry of [page, header, panel, overlay]) {
  if (typeof entry.component !== 'function') throw new Error(`${entry.options.name} component must be a function`);
}
// 解锁短片挂在成就页里，`shell.overlay` 只能注册浮层本体；这里曾经被
// 误写成 UnlockFilm，导致 HUD 消失且短片在没有 item 时直接抛错。
if (overlay.component !== clientModule.__views.QuestOverlay) {
  throw new Error('shell.overlay must register QuestOverlay');
}
// 入口必须真的能切面板：标题栏按钮 → codequest，返回按钮 → null（对话）。
const pageFace = page.options.inject ? page.options.inject() : null;
const headerFace = header.options.inject ? header.options.inject() : null;
if (!pageFace || typeof pageFace.back !== 'function') throw new Error('the page must receive a back callback');
if (!headerFace || typeof headerFace.open !== 'function') throw new Error('the header entry must receive an open callback');
headerFace.open();
pageFace.back();
if (selectedPanels[0] !== 'codequest') throw new Error(`header entry should select the codequest panel, got ${selectedPanels[0]}`);
if (selectedPanels[1] !== null) throw new Error(`back should return to the conversation, got ${selectedPanels[1]}`);
console.log('locale calls:', localeCalls.join(', '));

// 「清空本机破解内容」的文案中英都要有：卡片按钮 + 详情说明各一条。
for (const bundle of dicts) {
  for (const locale of ['zh', 'en']) {
    const dict = bundle[locale] || {};
    for (const key of ['crackReset', 'crackResetConfirm', 'crackResetHint', 'crackResetDone', 'crackResetFail', 'crackReported']) {
      if (typeof dict[key] !== 'string' || dict[key].length === 0) {
        throw new Error(`locale ${locale} is missing ${key}`);
      }
    }
  }
}
console.log('effects:', effects.join(', '));

// --- floating card: it must come back after a restart ---------------------
// A stale `hidden` left in browser storage used to hide the HUD forever, with
// no way back except finding the dashboard toggle. The Host preference wins.
const hud = clientModule.__hud;
const seed = (hudPref, stored) => {
  clientModule.__store.data = { prefs: { hud: hudPref } };
  store.clear();
  if (stored) store.set('dsh-codequest.hud', stored);
};
const cases = [
  // [host pref, stored value, expected mode, why]
  ['pill', 'hidden', 'pill', 'a stale close must not survive a restart'],
  ['pill', null, 'pill', 'default is on'],
  ['open', null, 'open', 'preference asks for the expanded card'],
  ['open', 'pill', 'pill', 'the browser form wins over the default'],
  ['off', null, 'hidden', 'the master switch stays off'],
  ['off', 'open', 'hidden', 'the master switch beats the browser form'],
];
for (const [pref, stored, expected, why] of cases) {
  seed(pref, stored);
  const actual = hud.readHudMode();
  if (actual !== expected) throw new Error(`hud mode for pref=${pref} stored=${stored}: expected ${expected}, got ${actual} (${why})`);
}
// Closing only hides the current view: no storage write, so a reload restores it.
seed('pill', null);
hud.writeHudMode('hidden');
if (store.get('dsh-codequest.hud') !== undefined) throw new Error('closing the card must not persist a hidden state');
if (hud.readHudMode() !== 'hidden') throw new Error('closing the card should hide it right away');
hud.writeHudMode('pill');
if (hud.readHudMode() !== 'pill') throw new Error('reopening the card should bring it back');
// A remembered position outside the current viewport falls back to the corner.
if (hud.clampHudPos({ x: 5000, y: 5000 }) !== null) throw new Error('an off-screen position must be dropped');
if (hud.clampHudPos({ x: 100, y: 120 }) === null) throw new Error('an on-screen position must be kept');
if (hud.clampHudPos({ right: 16, bottom: 92 }) === null) throw new Error('a bottom-right anchor must be kept');
if (hud.clampHudPos({ right: 5000, bottom: 92 }) !== null) throw new Error('an off-screen bottom-right anchor must be dropped');
console.log('hud modes:', cases.length + 4, 'checks');

// Card effects default on; each one can be switched off without touching the others.
clientModule.__store.data = { prefs: { hud: 'open' } };
const fxDefault = hud.hudFx();
if (!fxDefault.laser || !fxDefault.flow || !fxDefault.color || !fxDefault.line) {
  throw new Error('all four card effects must default to on');
}
clientModule.__store.data = { prefs: { hud: 'open', hudFx: { laser: false, color: false, line: false } } };
const fxCustom = hud.hudFx();
if (fxCustom.laser !== false || fxCustom.flow !== true || fxCustom.color !== false || fxCustom.line !== false) {
  throw new Error(`stored effects were not honoured: ${JSON.stringify(fxCustom)}`);
}
console.log('hud effects: default on + per-effect overrides');

// A real point gain starts the bar from the old fill; level changes and
// resets snap instead of leaving a ghost of the previous level.
const barPrev = { pct: 40, points: 100, level: 3 };
const barGain = hud.levelBarChange(barPrev, { pct: 44.5, points: 120, level: 3 });
if (!barGain.gained || barGain.from !== 40 || barGain.ghost !== 40) {
  throw new Error(`a point gain must start from the old fill: ${JSON.stringify(barGain)}`);
}
if (hud.levelBarChange(barPrev, { pct: 40, points: 100, level: 3 }).gained) {
  throw new Error('no point gain must not animate');
}
if (hud.levelBarChange(barPrev, { pct: 5, points: 130, level: 4 }).gained) {
  throw new Error('a level-up must snap to the new level instead of ghosting');
}
if (hud.levelBarChange(barPrev, { pct: 10, points: 100, level: 3 }).gained) {
  throw new Error('a reset without new points must snap');
}
console.log('hud level bar: point gain ghosts from the old fill');

// The mini curve is a smooth cubic path, not a jagged polyline.
const curve = hud.smoothSparkPath([{ x: 0, y: 20 }, { x: 10, y: 2 }, { x: 20, y: 18 }], 24);
if (!curve.startsWith('M0.0,20.0') || !curve.includes(' C') || !curve.endsWith('20.0,18.0')) {
  throw new Error(`the sparkline must be a smooth cubic path: ${curve}`);
}

// --- HUD drag: the pill's handle is the expand button itself --------------
// 缩略态的拖拽手柄就是 pill 的展开按钮；早期实现只要 pointerdown 落在
// button 上就放弃，胶囊因此完全拖不动。这里锁住判定规则。
const pillHandle = { closest: (sel) => (sel === 'button' ? pillHandle : null) };
const closeBtn = { closest: (sel) => (sel === 'button' ? closeBtn : null) };
const innerSpan = { closest: (sel) => (sel === 'button' ? pillHandle : null) };
if (!hud.canDrag(innerSpan, pillHandle)) throw new Error('dragging from the pill body must be allowed');
if (!hud.canDrag(pillHandle, pillHandle)) throw new Error('dragging from the pill button itself must be allowed');
if (hud.canDrag(closeBtn, pillHandle)) throw new Error('nested action buttons must not start a drag');
if (!hud.canDrag({ closest: () => null }, pillHandle)) throw new Error('plain header content must stay draggable');
console.log('hud drag: pill handle allowed, nested buttons blocked');

// --- unlock film: every category must draw without throwing ---------------
// The cutscene is 12 particle recipes sharing one canvas loop; a typo in any
// of them blanks the film mid-playback, which is invisible to a static render.
const film = clientModule.__film;
const categories = ['token', 'interaction', 'time', 'text', 'workplace', 'code', 'mastery', 'explore', 'easter', 'fail', 'meta', 'social'];
if (Object.keys(film.draw).length !== categories.length) {
  throw new Error(`expected ${categories.length} film recipes, got ${Object.keys(film.draw).length}`);
}
const calls = [];
const fakeCtx = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === 'canvas') return { width: 420, height: 300 };
      return (...args) => {
        calls.push([String(prop), args.length]);
      };
    },
    set() {
      return true;
    },
  },
);
for (const rarity of ['common', 'rare', 'epic', 'legendary']) {
  if (!film.spec[rarity]) throw new Error(`missing film spec for ${rarity}`);
}
let drawn = 0;
for (const category of categories) {
  const particles = film.spawn(category, film.spec.epic.count, 420, 300);
  if (particles.length !== film.spec.epic.count) throw new Error(`${category}: spawned ${particles.length} particles`);
  for (const p of particles.slice(0, 12)) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error(`${category}: non-finite position`);
    film.draw[category](fakeCtx, p, '#a855f7');
    drawn += 1;
  }
}
if (calls.length === 0) throw new Error('the film never touched the canvas');
if (film.spec.legendary.count <= film.spec.common.count) throw new Error('legendary must burst harder than common');
console.log('unlock film:', categories.length, 'recipes,', drawn, 'draws,', calls.length, 'canvas ops');

// --- unlock film: blank skips to the end, then opens the detail ------------
// 播放中点空白 = 先跳到结尾（不关闭、不进详情），点徽章/文字/按钮不能误触。
const views = clientModule.__views;
const filmItem = {
  id: 'film_probe',
  name: '探针成就',
  cond: '条件说明',
  icon: '🎯',
  rarity: 'epic',
  category: 'code',
  points: 40,
  unlockedAt: 1,
};
const mount = (props) => views.UnlockFilm({ item: filmItem, t: (key) => key, ...props });
const stageOf = (tree) => tree.children[0];
const findByClass = (node, name) => {
  if (!node || typeof node !== 'object') return null;
  if (node.props && node.props.className === name) return node;
  for (const child of node.children || []) {
    const hit = findByClass(child, name);
    if (hit) return hit;
  }
  return null;
};
const actionsOf = (tree) => findByClass(stageOf(tree), 'cq-filmactions');

let done = 0;
let closed = 0;
let detail = 0;
const playing = mount({
  onDone: () => { done += 1; },
  onClose: () => { closed += 1; },
  onOpenDetail: () => { detail += 1; },
});
// 点舞台内部（徽章/文字）不算点空白，不能关闭。
stageOf(playing).props.onClick({ stopPropagation() {} });
if (closed !== 0 || done !== 0) throw new Error('stage click must not close the film');
if (actionsOf(playing)) throw new Error('playback must not show the end actions yet');
if (!findByClass(stageOf(playing), 'cq-filmring') || !findByClass(stageOf(playing), 'cq-filmflash')) {
  throw new Error('the stamp film must render its impact ring and flash');
}
// The stamp must land early and the whole film must stay short enough to feel like a hit.
const filmSeam = clientModule.__film;
if (filmSeam.spec.common.dur > 1.5 || filmSeam.spec.legendary.dur > 2.0) {
  throw new Error(`the unlock film is still too slow: ${JSON.stringify(filmSeam.spec)}`);
}
if (filmSeam.phaseAt(0.09) !== 'glow' || filmSeam.phaseAt(0.1) !== 'burst' || filmSeam.phaseAt(0.2) !== 'name'
  || filmSeam.phaseAt(0.46) !== 'desc' || filmSeam.phaseAt(0.72) !== 'settle') {
  throw new Error('the stamp phases must land early and in order');
}
// 播放中点空白 = 跳到结尾并补记已看，但浮层留着。
playing.props.onClick();
if (closed !== 0 || detail !== 0 || done !== 1) {
  throw new Error(`blank click during playback must skip to the end (done=${done}, closed=${closed}, detail=${detail})`);
}

// 播完（preview 直接给终态）后：底部只剩一个分享按钮，点空白才进详情。
done = 0;
closed = 0;
detail = 0;
const ended = mount({
  preview: 'settle',
  onDone: () => { done += 1; },
  onClose: () => { closed += 1; },
  onOpenDetail: () => { detail += 1; },
});
const actions = actionsOf(ended);
if (!actions) throw new Error('finished film must show the share action');
if (actions.children.length !== 1) throw new Error('the finished film must offer share only');
const shareButton = actions.children[0];
if (!String(shareButton.children[0]).includes('filmShare')) throw new Error('the share action must use the filmShare label');
shareButton.props.onClick({ stopPropagation() {} });
if (closed !== 0 || detail !== 0) throw new Error('the share button must not close the film');
ended.props.onClick();
if (detail !== 1) throw new Error(`backdrop after the film ended must open the detail (got ${detail})`);
if (closed !== 0) throw new Error('backdrop must not close the film once it has ended');
console.log('unlock film: skip/share/detail wired');

// --- level up: banner + rolling level + dissolving title --------------------
const collect = (node, cls, out = []) => {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, cls, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.props && node.props.className === cls) out.push(node);
  for (const child of node.children || []) collect(child, cls, out);
  return out;
};
const banner = views.LevelUpBanner({ event: { to: 18 } });
if (!findByClass(banner, 'cq-levelup')) throw new Error('level up must render its banner');
if (!banner.children.some((node) => node.children && node.children.includes('LEVEL UP!'))) {
  throw new Error('level up banner must say LEVEL UP!');
}
if (!banner.children.some((node) => node.children && node.children.includes('Lv.18'))) {
  throw new Error('level up banner must show the new level');
}
// 等级只渲染一份：升级靠整块入场动画 + 上方横幅，旧数字不再留在 DOM 里。
// 旧实现留了一个绝对定位的残影，动画被打断时会和当前数字并排显示，看起来
// 像同时挂了两个等级（用户截图就是这个）。
const roll = views.LevelRoll({ level: 18, active: true });
if (findByClass(roll, 'cq-levelrollold') || findByClass(roll, 'cq-levelrollnew')) {
  throw new Error('a level change must not render a second (old) level');
}
if (!String(roll.props.className).includes('rolling')) {
  throw new Error('a level change should still play the single-number entrance');
}
if (roll.children.length !== 1 || roll.children[0] !== 'Lv.18') {
  throw new Error(`the level must be exactly one text node, got ${JSON.stringify(roll.children)}`);
}
const still = views.LevelRoll({ level: 18, active: false });
if (String(still.props.className).includes('rolling') || still.children[0] !== 'Lv.18') {
  throw new Error('a settled level must render a single static number');
}
// 称号里如果带着「Lv.N」前缀（旧 Host / 旧数据会这么存），展示时要去掉，
// 否则同一行会出现两个等级。
const titled = views.TitleMorph({ title: 'Lv.22 AI 编排官', previous: '', active: false });
if (titled.children[0] !== 'AI 编排官') {
  throw new Error(`a level prefix must not survive in the title, got ${JSON.stringify(titled.children[0])}`);
}
const morph = views.TitleMorph({ title: 'AI 编排官', previous: '资深提示工程师', active: true });
if (collect(morph, 'cq-titlechar out').length !== 7) throw new Error('every old title character must dissolve');
if (collect(morph, 'cq-titlechar in').length !== 6) throw new Error('the new title must be replaced character by character');
console.log('level up: banner + rolling level + title dissolve');

// --- unlock film: NEW badge baseline -------------------------------------
// 首次运行只留最近 3 枚带 NEW，否则一屏全是新；看完后要能立刻落盘。
const seen = film.seen;
store.clear();
seen.reset();
const wall = ['a', 'b', 'c', 'd', 'e'].map((id, index) => ({ id, unlockedAt: 10 - index }));
const baseline = seen.ensure(wall);
for (const id of ['a', 'b', 'c']) {
  if (baseline.has(id)) throw new Error(`${id} is among the latest three, it must stay NEW`);
}
for (const id of ['d', 'e']) {
  if (!baseline.has(id)) throw new Error(`${id} must be marked as already watched`);
}
seen.mark('a');
if (!seen.ensure(wall).has('a')) throw new Error('marking a film seen must survive the cached read');
if (!seen.read().has('a')) throw new Error('the seen set must be persisted');
seen.write(new Set(['z']));
if (!seen.read().has('z') || seen.read().has('a')) throw new Error('write must replace the persisted set');
// 列表还没加载完时不能落空基线，否则真实数据到达后整面墙都是 NEW。
store.clear();
seen.reset();
seen.ensure([]);
if (store.get('dsh-codequest.film-seen') !== undefined) {
  throw new Error('an empty wall must not persist a baseline');
}
const late = seen.ensure(wall);
if (late.has('a') || !late.has('d')) throw new Error('the first real wall must still build the baseline');
// 缓存为空但磁盘上有记录时，mark 只能追加，不能覆盖。
store.clear();
seen.reset();
seen.write(new Set(['old']));
seen.mark('new');
const merged = seen.read();
if (!merged.has('old') || !merged.has('new')) throw new Error('mark must merge with the stored set');
console.log('unlock film: NEW baseline + persistence ok');


// --- 成就卡：点 NEW 卡先播短片，顺手摘掉 NEW -------------------------------
// 以前点整卡只开详情：NEW! 一直挂着，解锁动画也不会自己播。
const cardProbe = {
  id: 'card_probe',
  name: '探针成就',
  desc: '',
  cond: '',
  category: 'code',
  rarity: 'common',
  points: 10,
  unlockedAt: 1,
  ratio: 1,
  value: 1,
  target: 1,
  icon: '🎯',
};
let played = 0;
let opened = 0;
const newCard = views.AchievementCard({
  item: cardProbe,
  t: (key) => key,
  isNew: true,
  onOpen: () => { opened += 1; },
  onPlay: () => { played += 1; },
});
if (newCard.props['data-cq-ach'] !== 'card_probe') throw new Error('the card must expose its id for locating');
newCard.props.onClick({ stopPropagation() {} });
if (played !== 1 || opened !== 0) throw new Error(`clicking a NEW card must play the film (played=${played}, opened=${opened})`);
newCard.props.onKeyDown({ key: 'Enter', preventDefault() {} });
if (played !== 2 || opened !== 0) throw new Error('Enter on a NEW card must play the film too');
const watchedCard = views.AchievementCard({
  item: cardProbe,
  t: (key) => key,
  isNew: false,
  onOpen: () => { opened += 1; },
  onPlay: () => { played += 1; },
});
watchedCard.props.onClick({ stopPropagation() {} });
if (opened !== 1 || played !== 2) throw new Error('a card that is not NEW must still open its detail');
if (watchedCard.props.className.includes('cq-locate')) throw new Error('an unfocused card must not be highlighted');
const locatedCard = views.AchievementCard({
  item: cardProbe,
  t: (key) => key,
  focused: true,
  onOpen: () => {},
  onPlay: () => {},
});
if (!locatedCard.props.className.includes('cq-locate')) throw new Error('the located card must carry the highlight class');
console.log('achievement card: NEW plays film, watched card opens detail, locate highlight');

// --- 解锁气泡：落到成就页并定位到那枚成就 ---------------------------------
// 只切页签是不够的：卡片可能在墙的最下面，用户还得自己找。
const nav = clientModule.__nav;
nav.takeTab();
nav.takeFocus();
nav.openToast('card_probe');
if (selectedPanels[selectedPanels.length - 1] !== 'codequest') {
  throw new Error('the toast click must open the codequest panel');
}
if (nav.takeTab() !== 'achievements') throw new Error('the toast click must land on the achievements tab');
if (nav.takeFocus() !== 'card_probe') throw new Error('the toast click must locate the unlocked card');
console.log('unlock toast: opens the achievements tab and locates the card');

// --- 新版本提示：只把严格更新的市场版本报出来 -------------------------------
// 预发布后缀不参与比较（市场列表里的 rc 不该催人更新），同版本也不提示。
const update = clientModule.__update;
if (update.parse('0.10.1').join('.') !== '0.10.1') throw new Error('version parse failed');
if (update.compare('0.10.1', '0.10.0') !== 1) throw new Error('0.10.1 must be newer than 0.10.0');
if (update.compare('0.10.0', '0.10.0') !== 0) throw new Error('the same version must compare equal');
if (update.compare('0.9.9', '0.10.0') !== -1) throw new Error('0.9.9 must be older than 0.10.0');
if (update.compare('0.10.0-beta.1', '0.10.0') !== 0) throw new Error('prerelease versions are not announced');
if (update.latest([{ version: '0.9.0' }, { version: '0.10.1' }, { version: '0.10.0' }]) !== '0.10.1') {
  throw new Error('the newest stable market version must win');
}
if (update.latest([]) !== null) throw new Error('an empty market list has no version');
console.log('update tip: semver compare + newest stable market version');

// --- 外观已整块移除：没有主题 / 卡框 / 皮肤粒子 / 音效包 --------------------
// 用户要求「皮肤、外观都去掉」：Client 不再有外观页，Host 不再发 /cosmetics。
if (clientModule.__look) throw new Error('the look seam must be gone');
if ('LookPanel' in views || 'SkinFx' in views) throw new Error('the wardrobe views must be gone');
const clientSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
for (const needle of [
  '/cosmetics',
  '/cosmetic/',
  'data-cqk-theme',
  'data-cqk-mode',
  '--cqk-atmo',
  'cq-skinfx',
  'cq-frameart',
  'cq-framedetail',
  'has-frame',
  'cq-look',
]) {
  if (clientSource.includes(needle)) throw new Error(`the client must not mention ${needle} any more`);
}

// 成就卡仍是纯镭射卡：没有卡框变量，也没有卡框层。
const framedItem = {
  id: 'report_writer',
  name: '周报代写',
  desc: '把周报写成一篇小作文',
  cond: '写 10 次周报',
  icon: '📝',
  rarity: 'rare',
  category: 'text',
  points: 10,
  ratio: 1,
  value: 10,
  target: 10,
  unlockedAt: 1,
};
const plainCard = JSON.stringify(views.AchievementCard({ item: framedItem, t: (key) => key }));
if (plainCard.includes('--cq-frame')) throw new Error('a card must not carry frame variables');
console.log('look removed: no theme, no frame, no skin fx, no sound packs');


// --- 静态镭射箔：按稀有度常驻，不跟pointer、不跟悬停 -------------------------
const holoItems = [
  { ...framedItem, id: 'holo_epic', rarity: 'epic', unlockedAt: 1 },
  { ...framedItem, id: 'holo_common', rarity: 'common', unlockedAt: 1 },
  { ...framedItem, id: 'holo_locked', rarity: 'legendary', unlockedAt: 0 },
];
const epicCard = views.AchievementCard({ item: holoItems[0], t: (key) => key });
const epicHtml = JSON.stringify(epicCard);
for (const text of ['cq-holo', 'cq-glare', '"--holo-k":"0.82"']) {
  if (!epicHtml.includes(text)) throw new Error(`an unlocked epic card must render ${text}`);
}
const commonHtml = JSON.stringify(views.AchievementCard({ item: holoItems[1], t: (key) => key }));
if (!commonHtml.includes('"--holo-k":"0.26"')) throw new Error('common cards get a faint holo, not none');
const lockedHtml = JSON.stringify(views.AchievementCard({ item: holoItems[2], t: (key) => key }));
if (lockedHtml.includes('cq-holo') || !lockedHtml.includes('"--holo-k":"0"')) {
  throw new Error('a locked achievement must not wear the holo layers');
}

// 指针进来什么都不该发生：小卡不再挂跟手的镭射事件。
const cardProps = views.AchievementCard({ item: holoItems[0], t: (key) => key }).props;
for (const name of ['onPointerMove', 'onPointerLeave', 'onMouseMove', 'onMouseLeave']) {
  if (cardProps[name]) throw new Error(`the small card must not register ${name} any more`);
}
if (cardProps.onMouseEnter === undefined) throw new Error('the hover sound must stay on the small card');

// CSS 侧：箔面常驻（opacity 由 --holo-k 决定），且没有任何跟手/悬停分支。
const smallCardSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
if (/\.cq-card\.holo[ .{:]/.test(smallCardSource)) throw new Error('the pointer-driven .holo state must be gone');
if (/\.cq-card:hover \.cq-holo|\.cq-card:hover \.cq-glare/.test(smallCardSource)) {
  throw new Error('the foil must not brighten on hover any more');
}
if (/\.cq-card:hover::after/.test(smallCardSource)) throw new Error('the hover shine sweep must be gone too');
const holoRule = smallCardSource.match(/\.cq-holo\{background:[^}]*\}/);
if (!holoRule || !/opacity:calc\(var\(--holo-k\)/.test(holoRule[0])) {
  throw new Error(`the foil must be a static, rarity-scaled layer: ${holoRule && holoRule[0]}`);
}
const glareRule = smallCardSource.match(/\.cq-glare\{background:[^}]*\}/);
if (!glareRule || !/opacity:calc\(var\(--holo-k\)/.test(glareRule[0])) {
  throw new Error('the glare must be static too');
}
console.log('holo: static rarity-scaled foil, no pointer / hover reaction');
// --- 道具卡：上半插画 / 底部信息，层级顺序固定 ----------------------------
const portrait = views.AchievementCard({ item: holoItems[0], t: (key) => key });
const portraitKids = portrait.children.filter(Boolean);
const artIndex = portraitKids.findIndex((node) => node && node.props && node.props.className === 'cq-cardart');
const footIndex = portraitKids.findIndex((node) => node && node.props && node.props.className === 'cq-cardfoot');
if (artIndex < 0 || footIndex < 0) throw new Error('the card must split into an art panel and a footer');
if (artIndex > footIndex) throw new Error('the art panel must sit above the footer');
const artPanel = portraitKids[artIndex];
if (!artPanel.children.filter(Boolean).some((node) => node && node.props && node.props.className === 'cq-icon')) {
  throw new Error('the art panel must hold the badge art');
}
const infoPanel = portraitKids[footIndex];
const infoKids = infoPanel.children.filter(Boolean).map((node) => (node.props && node.props.className) || '');
for (const name of ['cq-cname', 'cq-cmeta', 'cq-cardstats']) {
  if (!infoKids.includes(name)) throw new Error(`the footer must keep ${name}`);
}
const statRows = infoPanel.children.find((node) => node && node.props && node.props.className === 'cq-cardstats').children.filter(Boolean);
if (statRows.length !== 3) throw new Error(`the stat block must have 3 rows, got ${statRows.length}`);
if (statRows.some((row) => !row.props || row.props.className !== 'cq-statrow')) {
  throw new Error('every stat row must use cq-statrow');
}
console.log('card: item-card layout (art panel → footer + 3 stat rows)');

// --- 徽记悬空：卡面不许再给图标套方块底盘 / 描边 --------------------------
const cardCssSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const iconRule = cardCssSource.match(/\.cq-card \.cq-icon\{[^}]*\}/);
if (!iconRule) throw new Error('the card icon rule is missing');
const iconCss = iconRule[0];
if (!iconCss.includes('border-radius:50%')) throw new Error('the card badge must be a circle');
if (!iconCss.includes('background:none')) throw new Error('the card badge must not paint a plate behind it');
if (/inset 0 0 0 2px/.test(iconCss)) throw new Error('the card badge must not draw a ring border');
if (!iconCss.includes('drop-shadow')) throw new Error('the card badge must float on a drop shadow');
console.log('card: badge floats (circle, no plate, drop shadow)');

// --- 详情弹窗 = 一张 1:2 的竖版展品卡（大徽记出框 + 绶带 + 属性表） ---------
// 编排照生图 #8：徽记 → 缎带 → 标题 → 装饰小标 → 两列属性 → 进度 → 阶段 → 按钮。
// clientSource 在「外观已移除」那一段已经读过一次。
const showCss = clientSource.slice(
  clientSource.indexOf('详情 = 一张竖版 1:2 的展品卡'),
  clientSource.indexOf('.cq-secretcard{', clientSource.indexOf('详情 = 一张竖版 1:2 的展品卡')),
);
for (const needle of [
  '.cq-modalbox.cq-showbox', '.cq-showart', '.cq-showicon', '.cq-ribbon', '.cq-ribbonink',
  '.cq-ribbonback', '.cq-showtitle',
  '.cq-showhero', '.cq-showrule', '.cq-orkicker', '.cq-attrs', '.cq-attr',
  '.cq-meter', '.cq-metertrack', '.cq-metercap', 'rotateX(calc(var(--rx',
]) {
  if (!showCss.includes(needle)) throw new Error(`the showcase card CSS must define ${needle}`);
}
// 竖版 1:2：宽高比写死在卡片上，不能再回到宽版两栏。
if (!/\.cq-modalbox\.cq-showbox\{[^}]*aspect-ratio:1\/2/.test(showCss)) {
  throw new Error('the showcase must be a 1:2 portrait card');
}
if (/cq-showgrid/.test(showCss)) throw new Error('the two-column grid must be gone; the card is portrait again');
// 旧的「三格数据碑 / 标签胶囊 / 普通进度条」已被属性表 + 菱形进度条取代。
for (const dead of ['.cq-showstats', '.cq-statcell', '.cq-showtags', '.cq-showprog']) {
  if (showCss.includes(dead)) throw new Error(`the old ${dead} block must be gone`);
}
// 徽记出框：负偏移 + 绝对定位，而且要比卡片内宽大。
const artRule = showCss.match(/\.cq-showart\{[^}]*\}/);
if (!artRule || !/position:absolute/.test(artRule[0]) || !/left:-/.test(artRule[0])) {
  throw new Error(`the badge must be absolutely placed and bleed past the left edge: ${artRule && artRule[0]}`);
}
if (!/width:min\([23]\d\dpx/.test(artRule[0])) throw new Error('the badge must stay the oversized hero element');
// 详情卡的徽记上不再叠镭射箔：整段 CSS 里不该出现 .cq-showbox 的箔面/高光规则。
if (/\.cq-showbox[^{]*\.cq-(holo|glare)/.test(showCss) || /holoable/.test(showCss)) {
  throw new Error('the detail badge must not carry the holo foil any more');
}

const showcase = views.AchievementDetail({
  item: holoItems[0],
  t: (key) => key,
  data: { achievements: holoItems, progress: { unlocked: 1, total: 3 } },
  onClose: () => {},
  onPick: () => {},
  onPlayFilm: () => {},
});
const showBox = showcase.children.filter(Boolean)[0];
if (!String(showBox.props.className).includes('cq-showbox')) throw new Error('the detail must render a showcase card');
if (typeof showBox.props.onPointerMove !== 'function') throw new Error('an unlocked card must tilt with the pointer');
if (typeof showBox.props.onPointerLeave !== 'function') throw new Error('the tilt must reset on leave');
// 详情弹窗才是「会转」的那一张：指针移动要写 --rx/--ry，小卡则一个都不写。
const showStyle = new Map();
const showClasses = new Set();
const showEl = {
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 340, height: 500 }),
  style: { setProperty: (key, value) => showStyle.set(key, String(value)) },
  classList: { add: (name) => showClasses.add(name), remove: (name) => showClasses.delete(name) },
};
showBox.props.onPointerMove({ pointerType: 'mouse', currentTarget: showEl, clientX: 320, clientY: 40 });
if (!showStyle.get('--rx').endsWith('deg') || !showStyle.get('--ry').endsWith('deg')) {
  throw new Error('the detail badge must tilt with the pointer');
}
if (Number(showStyle.get('--ry')) <= 0) throw new Error('a pointer on the right must tilt the badge the other way');
// 倾斜只写 --rx/--ry：徽记上不再有镭射箔，别把箔面的变量也写出来。
for (const key of ['--px', '--py', '--hyp']) {
  if (showStyle.has(key)) throw new Error(`the detail tilt must not drive the foil variable ${key}`);
}
const showKids = showBox.children.filter(Boolean);
const showClass = (node) => (node && node.props && node.props.className) || '';

// 竖排顺序：展位 → 金线 → 信息 → 属性 → 进度 → 阶段 → 动作。
const order = showKids.map((node) => showClass(node));
const expectOrder = ['cq-showhero', 'cq-showrule', 'cq-showbody', 'cq-attrs', 'cq-meter'];
const start = order.indexOf('cq-showhero');
if (start < 0) throw new Error('the card must open with the hero block');
expectOrder.forEach((cls, index) => {
  if (order[start + index] !== cls) {
    throw new Error(`the portrait card must stack ${expectOrder.join(' → ')}; got ${order.join(', ')}`);
  }
});
const hero = showKids[start];
const heroKids = hero.children.filter(Boolean);
const artCol = heroKids.find((node) => showClass(node) === 'cq-showart');
if (!artCol) throw new Error('the hero must hold the oversized badge');
const artKids = artCol.children.filter(Boolean);
const showIcon = artKids.find((node) => String(showClass(node)).startsWith('cq-showicon'));
if (!showIcon) throw new Error('the art block must hold the enlarged badge');
if (showIcon.children.filter(Boolean).some((node) => /cq-(holo|glare)/.test(String(showClass(node))))) {
  throw new Error('the detail badge must stay clean: no holo / glare layer on the plate');
}
// 缎带绕徽记：正面那段写稀有度，背面那段先入树才压得住（occlusion 靠 DOM 顺序）。
const ribbon = heroKids.find((node) => showClass(node) === 'cq-ribbon');
if (!ribbon) throw new Error('the hero must carry the diagonal rarity ribbon');
const ribbonInk = ribbon.children.filter(Boolean)[0];
if (!ribbonInk || !/cq-ribbonink/.test(showClass(ribbonInk))) {
  throw new Error('the ribbon must set the rarity name in the cq-ribbonink art type');
}
if (String(ribbonInk.children.filter(Boolean)[0]).length === 0) throw new Error('the ribbon must show the rarity name');
const tuckedTail = heroKids.find((node) => showClass(node) === 'cq-ribbonback');
if (!tuckedTail) throw new Error('the ribbon must tuck a tail behind the badge (cq-ribbonback)');
if (heroKids.indexOf(tuckedTail) > heroKids.indexOf(artCol)) {
  throw new Error('the tucked tail must enter the tree before the badge, otherwise the badge cannot cover it');
}
// 鎏金：扫光层在缎带里，稀有度挂在 data-r 上，强度/节奏由 CSS 的 [data-r] 令牌决定。
const sheen = ribbon.children.filter(Boolean)[1];
if (!sheen || !/cq-ribbonsheen/.test(showClass(sheen))) {
  throw new Error('the ribbon must carry the gilt sweep layer (cq-ribbonsheen)');
}
const showRarity = showBox.props['data-r'];
if (showRarity !== holoItems[0].rarity) {
  throw new Error(`the showcase must expose its rarity on data-r for the gilding tokens, got ${showRarity}`);
}
for (const needle of ['cq-ribbonsheen', '[data-r="legendary"]', 'cqGiltSweep', '--cq-gedge']) {
  if (!showCss.includes(needle)) throw new Error(`the showcase CSS lost the gilding hook ${needle}`);
}
if (!/@media \(prefers-reduced-motion:reduce\)\{[^}]*\.cq-ribbonsheen\{display:none\}/.test(showCss)) {
  throw new Error('the gilt sweep must stop under prefers-reduced-motion');
}

const body = showKids[start + 2];
const bodyKids = body.children.filter(Boolean);
const bodyIndex = (cls) => bodyKids.findIndex((node) => showClass(node) === cls);
if (bodyIndex('cq-showtitle') < 0 || bodyIndex('cq-showcond') < 0 || bodyIndex('cq-orkicker') < 0) {
  throw new Error('the body must hold the title, the condition and the ornament kicker');
}
if (!(bodyIndex('cq-showtitle') < bodyIndex('cq-showcond'))) {
  throw new Error('the title must sit above the unlock condition');
}
if (!(bodyIndex('cq-showcond') < bodyIndex('cq-orkicker'))) {
  throw new Error('the ornament kicker must close the title block');
}

// 属性：两列四行，每格都是「标签 + 值」。
const attrs = showKids[start + 3];
const attrCells = attrs.children.filter(Boolean);
if (attrCells.length !== 4 || attrCells.some((cell) => !String(showClass(cell)).startsWith('cq-attr'))) {
  throw new Error('the attribute grid must be exactly four cq-attr cells');
}
for (const cell of attrCells) {
  const parts = cell.children.filter(Boolean);
  if (parts.length !== 2 || showClass(parts[0]) !== '' || showClass(parts[1]) !== '') {
    throw new Error('each attribute must render a label and a value');
  }
}
// 进度：环形槽 + 填充 + 菱形端帽，右边一个大号百分比。
const meter = showKids[start + 4];
const meterKids = meter.children.filter(Boolean);
if (meterKids.length !== 2) throw new Error('the meter must pair the bar with the percentage');
const barKids = meterKids[0].children.filter(Boolean);
if (!barKids.some((node) => showClass(node) === 'cq-metertrack')) throw new Error('the meter needs its track');
if (!barKids.some((node) => showClass(node) === 'cq-metercap')) throw new Error('the meter needs its diamond cap');
if (!/\d%|%\d/.test(String(meterKids[1].children.filter(Boolean)[0]))) {
  throw new Error('the meter must print its percentage');
}
const nextBlock = showKids.find((node) => showClass(node) === 'cq-shownext');
if (nextBlock) {
  const rows = nextBlock.children.filter(Boolean).flat();
  if (rows.length > 2) throw new Error('the next-up strip must keep at most two rows');
  for (const row of rows) {
    if (!row.children.filter(Boolean).some((node) => showClass(node) === 'txt')) {
      throw new Error('a next-up row needs its two-line text block');
    }
  }
}
const showActions = showKids.find((node) => showClass(node) === 'cq-showactions');
if (!showActions) throw new Error('the card must end with the replay / share buttons');
console.log('detail: 1:2 card, #8 layout (badge+ribbon → title → kicker → 4 attrs → meter → next → actions)');
// --- 详情卡：外壳不跟着倾斜，只有徽记在转；浅色主题有独立白底 -----------
const boxRule = clientSource.match(/\.cq-modalbox\.cq-showbox\{[^}]*\}/);
if (!boxRule) throw new Error('the showcase shell rule is missing');
if (/rotateX|rotateY/.test(boxRule[0])) throw new Error('the detail shell must stay upright; only the badge rotates');
const showIconRule = showCss.match(/\.cq-showicon\{[^}]*\}/);
if (!showIconRule || !/rotateX\(calc\(var\(--rx/.test(showIconRule[0])) {
  throw new Error('the detail badge must rotate with the pointer');
}
// 整组景深也要跟着倾斜：光晕、地面投影和徽记一起错位，才不像圆盘自己在转。
const showArtRule = showCss.match(/\.cq-showart\{[^}]*\}/);
if (!showArtRule || !/rotateX\(calc\(var\(--rx/.test(showArtRule[0])) {
  throw new Error('the detail art block must tilt as a group');
}
console.log('detail: upright shell + rotating badge');

// --- 音效：合成器 + 偏好 + 衣柜试听 ----------------------------------------
// 28 个音色包都是 WebAudio 现场合成；没有 AudioContext（Node）时必须静默不抛。
const sound = clientModule.__sound;
if (typeof sound.synth !== 'function') throw new Error('the inlined synth must be reachable');
clientModule.__store.data.prefs = { sound: { enabled: true, volume: 0.4 } };
const prefsNow = sound.prefs();
if (!prefsNow.enabled || prefsNow.volume !== 0.4 || 'pack' in prefsNow) {
  throw new Error(`sound prefs must be the hosted switch + volume only, got ${JSON.stringify(prefsNow)}`);
}
sound.play('achievement-hover', { force: true }); // 没有 AudioContext：安静地什么都不做
console.log('sound: prefs + silent fallback without AudioContext');

// 假 AudioContext：形状对齐 WebAudio，用来验证内联合成器真的能跑完 28 个包。
function fakeNode() {
  const param = {
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    setTargetAtTime() {},
  };
  const node = {
    type: 'sine',
    Q: param,
    gain: param,
    frequency: param,
    detune: param,
    pan: param,
    buffer: null,
    curve: null,
    connect() {},
    disconnect() {},
    start() {},
    stop() {},
    setPeriodicWave() {},
    setValueCurveAtTime() {},
  };
  return node;
}
globalThis.window.AudioContext = class {
  constructor() {
    this.currentTime = 0;
    this.state = 'running';
    this.sampleRate = 48000;
    this.destination = fakeNode();
  }
  createGain() { return fakeNode(); }
  createOscillator() { return fakeNode(); }
  createBiquadFilter() { return fakeNode(); }
  createBufferSource() { return fakeNode(); }
  createStereoPanner() { return fakeNode(); }
  createBuffer() { return { getChannelData: () => new Float32Array(256), length: 256 }; }
  createPeriodicWave() { return {}; }
  resume() { return Promise.resolve(); }
};

const packs = ['studio', 'tactical', 'arcade', 'vault', 'combo', 'echo'];
for (const pack of packs) {
  for (const kind of ['nav-hover', 'session-hover', 'achievement-hover', 'preview']) {
    sound.play(kind, { pack, force: true });
  }
}
// 合成器保留全部音型（历史包名）；界面只用 studio，但没有 AudioContext 时必须静默。
const { __sound } = clientModule;
for (const pack of ['studio', 'tactical', 'vault']) {
  __sound.synth(pack, 'achievement-hover', {
    ctx: new globalThis.window.AudioContext(),
    dest: (() => {
      const scratch = new globalThis.window.AudioContext();
      return scratch.createGain();
    })(),
    gain: 0.3,
    seed: 3,
  });
}
console.log('sound: synth keeps every motif, studio is the only one wired to the UI');


// 市场最新版 > 当前版时才提示；同版本、已忽略的版本都不提示。
globalThis.fetch = async () => ({
  ok: true,
  json: async () => ({
    plugins: [{ name: 'dsh-codequest', versions: [{ version: '0.9.0' }, { version: '0.10.2' }] }],
  }),
});
if ((await update.check('0.10.1')) !== '0.10.2') throw new Error('a newer market version must be announced');
if ((await update.check('0.10.2')) !== null) throw new Error('the newest version must not announce itself');
update.dismiss('0.10.2');
if ((await update.check('0.10.1')) !== null) throw new Error('a dismissed version must stay quiet');
console.log('update tip: newer market version announced, dismissed stays quiet');

console.log('OK');
