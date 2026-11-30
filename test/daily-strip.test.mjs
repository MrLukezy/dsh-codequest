/**
 * 日报「近 30 天」横滑条的交互回归：30 根柱子在正常面板宽度下应该铺满一条、
 * 不出原生滚动条；真的铺不下时才用滚轮/拖拽横移，而且拖完那一下不能算点选。
 *
 * 用假 DOM 元素 + 收集到的 effect 回调直接跑挂载逻辑（静态渲染验不了交互）。
 * 本文件不碰 React 真身，也不需要浏览器。
 */
import fs from 'node:fs';

let captured = null;
const storage = new Map();
globalThis.window = {
  __ModuleLoader__: { load: (entry) => (captured = entry) },
  location: { pathname: '/dsh/' },
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

const effects = [];
const refs = [];
const noop = () => {};

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
  useEffect: (fn) => effects.push(fn),
  useLayoutEffect: noop,
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => {
    const ref = { current: initial };
    refs.push(ref);
    return ref;
  },
  Fragment: 'fragment',
};
globalThis.React = fakeReact;

/** 30 天假数据：足够让 buildDailyReport 铺满整条。 */
const dayKey = (offset) => {
  const date = new Date(Date.now() - offset * 86_400_000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const dailyTokens = {};
for (let back = 0; back < 40; back += 1) dailyTokens[dayKey(back)] = (back + 1) * 1_000_000;
const data = {
  stats: { dailyTokens, dailySessions: {}, dailyPrompts: {} },
  achievements: [],
};

await import('../client.js');
const mod = captured.factory((name) => {
  if (name === 'react') return fakeReact;
  throw new Error(`unexpected module request: ${name}`);
});
const views = mod.__views;
if (typeof views.DailyTab !== 'function') throw new Error('missing DailyTab');

function makeStrip({ client = 640, scroll = 840 } = {}) {
  const listeners = new Map();
  const classes = new Set();
  return {
    clientWidth: client,
    scrollWidth: scroll,
    scrollLeft: 0,
    classes,
    listeners,
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    querySelector: () => null,
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const tree = views.DailyTab({ data, t: (key) => key, locale: 'zh' });
assert(tree, 'DailyTab rendered nothing');

// 横滑条的 ref 是组件里最后创建的那个（前面是数字滚动用的 prev）。
const strip = makeStrip();
refs[refs.length - 1].current = strip;
for (const effect of effects) effect();

assert(strip.listeners.has('wheel'), 'the strip must listen to wheel events');
assert(strip.listeners.has('pointerdown'), 'the strip must support drag panning');
assert(strip.classes.has('cq-dailyweek-pan'), 'an overflowing strip must get the pan affordance');

// 竖直滚轮换横向：省得去够那根隐藏的滚动条。
let prevented = 0;
strip.listeners.get('wheel')({ deltaX: 0, deltaY: 60, preventDefault: () => { prevented += 1; } });
assert(strip.scrollLeft === 60 && prevented === 1, `vertical wheel must pan the strip (got ${strip.scrollLeft})`);

// 触控板的横向增量同样认。
strip.listeners.get('wheel')({ deltaX: 40, deltaY: 2, preventDefault: noop });
assert(strip.scrollLeft === 100, `horizontal delta must pan the strip (got ${strip.scrollLeft})`);

// 滚到头就把滚轮还给页面，否则整页会被卡在横滑条上。
strip.scrollLeft = 200;
prevented = 0;
strip.listeners.get('wheel')({ deltaX: 0, deltaY: 60, preventDefault: () => { prevented += 1; } });
assert(prevented === 0 && strip.scrollLeft === 200, 'wheel at the end must fall through to the page');

// 拖拽平移。
strip.scrollLeft = 100;
strip.listeners.get('pointerdown')({ button: 0, clientX: 300 });
strip.listeners.get('pointermove')({ clientX: 240 });
assert(strip.scrollLeft === 160, `drag must pan the strip (got ${strip.scrollLeft})`);
strip.listeners.get('pointerup')({});

// 拖完补发的 click 不能把页面切到「拖到的那一天」；普通点击必须放行。
let stopped = 0;
strip.listeners.get('click')({ stopPropagation: () => { stopped += 1; }, preventDefault: noop });
assert(stopped === 1, 'the click that ends a drag must be swallowed');
strip.listeners.get('click')({ stopPropagation: () => { stopped += 1; }, preventDefault: noop });
assert(stopped === 1, 'a plain click must still reach the day button');

// 铺得下的时候：不要遮罩，也不要抢滚轮。
const roomy = makeStrip({ client: 1010, scroll: 1010 });
refs[refs.length - 1].current = roomy;
effects[effects.length - 1]();
assert(!roomy.classes.has('cq-dailyweek-pan'), 'a fitting strip must not get the pan affordance');
prevented = 0;
roomy.listeners.get('wheel')({ deltaX: 0, deltaY: 60, preventDefault: () => { prevented += 1; } });
assert(prevented === 0, 'wheel must stay with the page when nothing overflows');

// 30 根柱子：列宽可伸缩（铺满），窄面板才退回滚动。
const styles = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
assert(/\.cq-dailycol\{[^}]*flex:1 1 0/.test(styles), 'day columns must be able to stretch to fill the strip');
assert(/\.cq-dailyweek\{[^}]*scrollbar-width:none/.test(styles), 'the strip must hide its native scrollbar');

console.log('daily strip: fill + wheel + drag + click guard ok');
