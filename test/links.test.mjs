/**
 * 模型 × 工具 双链图的数据与渲染回归。
 *
 * 「数据」页那张图必须画真实归属：Host 折叠时把每次 tool/call 记到当时生效的模型上。
 * 这个测试钉住三件事：
 *   - 归属按事件顺序（request/header、assistant/message 都能改当前模型）
 *   - 模型之前的工具调用不会被硬塞给任何人
 *   - 图本身会折叠长尾、空数据整块不画
 *
 * Run: node test/links.test.mjs
 */
import { foldSession, aggregate, FOLD_VERSION } from '../scan.js';

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

// 一份手写的会话：a 模型跑两次 read，b 模型跑一次 edit，开头有一次「还不知道是谁」的 grep。
const events = [
  { type: 'user/message', time: 1, data: { text: '开始', source: { kind: 'user' } } },
  { type: 'tool/call', time: 2, data: { name: 'grep', arguments: {} } },
  { type: 'request/header', time: 3, data: { header: { config: { model: 'model-a', provider: 'p' } } } },
  { type: 'tool/call', time: 4, data: { name: 'read', arguments: { path: 'a.js' } } },
  { type: 'tool/call', time: 5, data: { name: 'read', arguments: { path: 'b.js' } } },
  {
    type: 'assistant/message',
    time: 6,
    data: { message: { text: '好了', source: { kind: 'model', model: 'model-b', provider: 'p' } } },
  },
  { type: 'tool/call', time: 7, data: { name: 'edit', arguments: { path: 'c.cs' } } },
];

const fold = foldSession({ id: 's1', createdAt: 1 }, events);
assert(fold.tools.read === 2 && fold.tools.edit === 1 && fold.tools.grep === 1, 'tools must still be counted');
assert(fold.pairs['model-a'] && fold.pairs['model-a'].read === 2, 'model-a must own the two read calls');
assert(fold.pairs['model-b'] && fold.pairs['model-b'].edit === 1, 'model-b must own the edit call');
assert(Object.values(fold.pairs).every((bucket) => !bucket.grep), 'a call before any model must stay unattributed');

const metrics = aggregate({ s1: { fold } });
assert(Array.isArray(metrics.modelTools) && metrics.modelTools.length === 2, 'aggregate must flatten model → tool pairs');
assert(metrics.modelTools[0][0] === 'model-a' && metrics.modelTools[0][2] === 2, 'pairs must be sorted by call count');
assert(FOLD_VERSION >= 6, 'model → tool pairs change the fold shape, so FOLD_VERSION must move');

// ---- 渲染：折叠长尾 + 空数据不画 ----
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

const noop = () => {};
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
  useEffect: noop,
  useLayoutEffect: noop,
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
  Fragment: 'fragment',
};

await import('../client.js');
const mod = captured.factory((name) => {
  if (name === 'react') return fakeReact;
  throw new Error(`unexpected module request: ${name}`);
});
const LinkFlow = mod.__views.LinkFlow;
assert(typeof LinkFlow === 'function', 'missing LinkFlow');

const walk = (node, out) => {
  if (node == null || node === false) return out;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (node.props && typeof node.props.className === 'string') out.classes.push(node.props.className);
  if (typeof node.type === 'function') walk(node.type({ ...node.props, children: node.children }), out);
  else if (node.type) out.tags.push(node.type);
  for (const child of node.children || []) walk(child, out);
  return out;
};

const t = (key) => key;
const empty = LinkFlow({ links: [], t });
assert(empty == null, 'no data must render nothing, not a fake chart');

const links = [
  ['model-a', 'read', 60],
  ['model-a', 'edit', 20],
  ['model-b', 'read', 10],
  ['model-c', 'glob', 6],
  ['model-d', 'glob', 4],
  ['model-e', 'grep', 3],
  ['model-f', 'write', 2],
  ['model-g', 'read', 1],
];
const tree = LinkFlow({ links, t });
const out = walk(tree, { classes: [], tags: [] });
assert(out.tags.includes('svg'), 'the flow chart must be an svg');
assert(out.classes.some((name) => name === 'cq-flowsvg'), 'missing the flow svg class');
const linksDrawn = out.classes.filter((name) => name.startsWith('cq-flowlink')).length;
const nodes = out.classes.filter((name) => name.startsWith('cq-flownode')).length;
// 7 个模型只留前 5 个，f/g 折成「其他」；5 件工具都留下了 → 8 条流、6+5 个节点。
assert(linksDrawn === 8, `long-tail folding must leave 8 ribbons, got ${linksDrawn}`);
assert(nodes === 11, `expected 6 model nodes + 5 tool nodes, got ${nodes}`);

console.log('model → tool links: fold attribution + long-tail folding + empty state ok');