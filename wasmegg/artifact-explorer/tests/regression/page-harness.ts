// Mounts the real ArtifactMissionOptimizer.vue without a DOM. A spec stubs the child components, the worker client and
// the network with `vi.mock`, which only works from the spec's own file.
import { createRenderer, defineComponent, h, ref, type Component, type Ref } from 'vue';

interface Node {
  tag: string;
  children: Node[];
  parent: Node | null;
  text?: string;
}

const node = (tag: string, text?: string): Node => ({ tag, children: [], parent: null, text });
function detach(child: Node) {
  if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
  child.parent = null;
}

const { createApp } = createRenderer<Node, Node>({
  patchProp: () => {},
  insert: (child, parent, anchor) => {
    detach(child);
    child.parent = parent;
    const i = anchor ? parent.children.indexOf(anchor) : -1;
    if (i >= 0) parent.children.splice(i, 0, child);
    else parent.children.push(child);
  },
  remove: detach,
  createElement: tag => node(tag),
  createText: text => node('#text', text),
  createComment: text => node('#comment', text),
  setText: (n, text) => {
    n.text = text;
  },
  setElementText: (el, text) => {
    el.children = [];
    el.text = text;
  },
  parentNode: n => n.parent,
  nextSibling: n => (n.parent ? (n.parent.children[n.parent.children.indexOf(n) + 1] ?? null) : null),
});

// The module of a child component that renders nothing.
export const stub = () => ({
  default: defineComponent({ inheritAttrs: false, setup: () => () => h('stub') }),
});

// What the page exposes to its template, as far as the specs read it.
export interface PageState {
  playerId: string;
  playerLoadError: string;
  loadingPlayer: boolean;
  computing: boolean;
  computeError: string;
  noAnswerMessage: string;
  solutionViews: { solution: { choiceHistory: { numShipsLaunched: number }[] } }[];
  submitPlayerId(id: string): Promise<void>;
}

const mounted: (() => void)[] = [];

export function mountPage(page: Component, artifactIds: string[]): { state: PageState; unmount: () => void } {
  const instance = ref<PageState | null>(null) as Ref<PageState | null>;
  const app = createApp(defineComponent({ setup: () => () => h(page, { artifactIds, ref: instance }) }));
  // vitest compiles the components for SSR, and that output registers itself on this context and has no render
  // function, which Vue warns about. Any other warning fails the spec.
  app.provide(Symbol.for('v-scx'), { modules: new Set() });
  app.config.warnHandler = message => {
    if (!message.startsWith('Component is missing template')) throw new Error(message);
  };
  app.mount(node('root'));
  const unmount = () => app.unmount();
  mounted.push(unmount);
  return { state: instance.value!, unmount };
}

// Unmounts what a failed test left mounted, whose solves would otherwise reach the next test.
export function unmountAll() {
  for (const unmount of mounted.splice(0)) unmount();
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Waits out the page's 250 ms debounce and then its solve.
export async function settle(state: PageState, maxMs = 90_000) {
  const until = Date.now() + maxMs;
  await sleep(350);
  while (state.computing && Date.now() < until) await sleep(20);
}

// `lib/utils` reads and writes `localStorage[key]` as plain properties.
export function memoryStorage(): Record<string, unknown> {
  const storage: Record<string, unknown> = {};
  Object.defineProperty(storage, 'removeItem', { value: (key: string) => void delete storage[key] });
  return storage;
}
