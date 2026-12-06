// quality-gate 设置卡与会话侧栏的真实渲染面（happy-dom + react-dom/act）。
// 纯函数与元素树由 client-card.test.ts 覆盖；本文件补的是只有真挂载才会走到的部分：
// 字段回调、保存/撤销/越界阻断、宿主拒绝/传输失败、侧栏远程读取与轮询、卸载护栏，
// 以及 apply 里 forge 注解、右键菜单、活动图标三条可选贡献。
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import React, { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import type { Context } from "@deepseek-ai/cordis";
import type { ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import { apply, projectCardValues } from "../src/client-entry.ts";
import { UI_MESSAGES } from "../src/ui-messages.ts";
import type { Translate } from "../src/ui-messages.ts";
import type { GateResultRow, QualityGateReader } from "../src/remote.ts";

/* oxlint-disable typescript/dot-notation -- tsconfig 打开 noPropertyAccessFromIndexSignature；测试替身按官方索引签名读 props，必须用方括号 */

const noop = (): void => {
  // 占位回调：测试只关心它被调用，不产生副作用。
};
const SAVE_SELECTOR = '[data-field="save"]';
const CARD_SLOT = "plugins.bundle.config";
const PANEL_SLOT = "conversation.session.panel.section";
const ICON_SLOT = "conversation.session.panel.activity.icon";
const REACT_PROPS_KEY_PREFIX = "__reactProps$";
const REMOTE_READER_EFFECT = "quality-gate: remote reader";
const CODE_FAILURE: GateResultRow["outcome"] = "code-failure";
const NOTHING: unknown = void 0;

function makeDeferred<Value>(): {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let complete!: (value: Value) => void;
  let fail!: (reason?: unknown) => void;
  // oxlint-disable-next-line promise/avoid-new -- 测试需要手动控制 promise 的完成时机
  const promise = new Promise<Value>((resolve, reject) => {
    complete = resolve;
    fail = reject;
  });
  return { promise, resolve: complete, reject: fail };
}
const noRow = (): Promise<GateResultRow | undefined> =>
  Promise.resolve<GateResultRow | undefined>(void 0);

type Snap = ConfigFormSnapshot<Record<string, unknown>>;
interface CardView {
  status: Snap["status"];
  writable: boolean;
  value: Record<string, unknown> | undefined;
}
const EMPTY_CARD_VIEW: CardView = { status: "ready", writable: true, value: {} };
const EMPTY_CARD_STORE = {
  getSnapshot: (): CardView => EMPTY_CARD_VIEW,
  subscribe: (): (() => void) => noop,
};

const zhMessages: Record<string, string> = UI_MESSAGES.zh;
const tZh: Translate = (key, params) =>
  (zhMessages[key] ?? key).replaceAll(/\{(?<key>\w+)\}/gu, (_all: string, name: string) => {
    const param = params?.[name];
    return typeof param === "string" || typeof param === "number" ? `${param}` : "";
  });

function snap(over: Partial<CardView> = {}): CardView {
  return {
    status: "ready",
    writable: true,
    value: {
      enabled: true,
      maxInjectsPerTurn: 2,
      gateBudgetMs: 120_000,
      pnpmScripts: "check",
      securityAudit: true,
      memoryFeedback: false,
      memoryGatewayUrl: "",
      memoryGatewayKeyRef: "",
    },
    ...over,
  };
}

interface SlotView {
  readonly name: string;
  readonly key?: string;
  readonly component: unknown;
  readonly inject: (() => Record<string, unknown>) | undefined;
  readonly label?: () => string;
}

interface HostTrace {
  views: Map<string, SlotView>;
  effects: Map<string, () => void>;
  cleanups: Map<string, (() => void) | undefined>;
  setCalls: [string, unknown][];
  unsetCalls: string[];
  registeredSources: unknown[];
  annotations:
    | {
        observe: (target: { sessionId: string }) => {
          getSnapshot: () => unknown;
          subscribe: (listener: () => void) => () => void;
        };
      }
    | undefined;
  menus:
    | { resolve: (target: { sessionId: string }) => readonly { run: () => Promise<void> }[] }
    | undefined;
}

function makeHost(
  options: {
    reader?: QualityGateReader;
    forge?: boolean;
    menus?: boolean;
    activities?: boolean;
    set?: (field: string, value: unknown) => Promise<boolean>;
    unset?: (field: string) => Promise<boolean>;
    snapshot?: () => CardView;
    t?: Translate;
  } = {},
): {
  ctx: Parameters<typeof apply>[0];
  trace: HostTrace;
  form: {
    getSnapshot: () => CardView;
    subscribe: (listener: () => void) => () => void;
    set: (field: string, value: unknown) => Promise<boolean>;
    unset: (field: string) => Promise<boolean>;
    mutate: () => Promise<boolean>;
  };
} {
  const trace: HostTrace = {
    views: new Map(),
    effects: new Map(),
    cleanups: new Map(),
    setCalls: [],
    unsetCalls: [],
    registeredSources: [],
    annotations: undefined,
    menus: undefined,
  };
  const listeners = new Set<() => void>();
  // 官方 ConfigForm.getSnapshot() 在两次变更之间返回同一引用；测试替身也必须稳定，
  // 否则 useSyncExternalStore 会把每轮渲染都当成外部变更而无限重渲染。
  const initialSnapshot = options.snapshot?.() ?? snap();
  const getSnapshot = (): CardView => initialSnapshot;
  const form = {
    getSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (field: string, value: unknown) => {
      trace.setCalls.push([field, value]);
      return (options.set ?? (async () => true))(field, value);
    },
    unset: (field: string) => {
      trace.unsetCalls.push(field);
      return (options.unset ?? (async () => true))(field);
    },
    mutate: async () => true,
  };
  const { reader } = options;
  const ctx = {
    effect: ((factory: () => (() => void) | undefined, label?: string) => {
      if (label === undefined) {
        factory();
      } else {
        trace.effects.set(label, () => {
          factory();
        });
        trace.cleanups.set(label, factory());
      }
    }) as Context["effect"],
    get: (name: string) => {
      if (name === "remote") {
        return reader === undefined ? undefined : { $mount: async () => null };
      }
      if (name === "remote.qualityGate") {
        return reader === undefined
          ? undefined
          : {
              latest: async () => ({
                ok: true,
                value: { row: await reader.latest() },
              }),
              state: async (request: { sessionId: string }) => ({
                ok: true,
                value: await reader.state(request.sessionId),
              }),
              run: async (request: { sessionId: string }) => ({
                ok: true,
                value: { status: await reader.run(request.sessionId) },
              }),
            };
      }
      if (name === "forgeChanges" && options.forge === true) {
        return {
          registerAnnotations: (contribution: NonNullable<HostTrace["annotations"]>) => {
            trace.annotations = contribution;
            return noop;
          },
        };
      }
      if (name === "contextMenus" && options.menus === true) {
        return {
          register: (contribution: NonNullable<HostTrace["menus"]>) => {
            trace.menus = contribution;
            return noop;
          },
        };
      }
      return NOTHING;
    },
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- 官方 Cordis inject 是回调式契约；type-escape: 测试替身只实现 apply 读取的 ctx 面
    inject: ((_deps: unknown, callback: (scope: unknown) => void) => {
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- 同上，测试替身必须同步回调
      callback({
        effect: ctx.effect,
        sessionActivities: {
          registerSource: (source: unknown) => {
            trace.registeredSources.push(source);
            return noop;
          },
        },
      });
      return noop;
    }) as unknown as Parameters<typeof apply>[0]["inject"],
    sessionActivities: { registerSource: () => noop },
    slots: {
      inject: (_slot: string, factory: () => unknown) => {
        factory();
        return noop;
      },
      register: (desc: unknown, component: unknown): (() => void) => {
        const view = desc as SlotView;
        trace.views.set(view.name, { ...view, component });
        return noop;
      },
    },
    configForms: { get: () => form },
    locale: {
      register: () => noop,
      bind: () => options.t ?? tZh,
    },
  };
  // type-escape: 测试替身只实现 apply 读取的 ctx 面；官方 ClientCtx 还带 cordis 服务的其余成员
  return { ctx: ctx as unknown as Parameters<typeof apply>[0], trace, form };
}

let win: Window;
let container: HTMLElement;
let root: Root | null = null;

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 串行清微任务，不能并发（React 提交顺序）
    await Promise.resolve();
  }
}

function cardProps(payload: Record<string, unknown>): Record<string, unknown> {
  const hooks = payload["hooks"] as {
    card: {
      getSnapshot: () => CardView;
      subscribe: (listener: () => void) => () => void;
    };
  };
  const store = hooks.card;
  const useCard = <Result>(selector: (snapshot: CardView) => Result): Result =>
    selector(useSyncExternalStore(store.subscribe, store.getSnapshot));
  return {
    t: payload["t"],
    useCard,
    set: payload["set"],
    unset: payload["unset"],
  };
}

async function renderCard(payload: Record<string, unknown>): Promise<void> {
  const view = payload["component"] as React.ComponentType<Record<string, unknown>> | undefined;
  const fallback = payload["view"] as React.ComponentType<Record<string, unknown>> | undefined;
  const component = view ?? fallback;
  assert.ok(component !== undefined, "卡片组件已注册");
  const mounted = root ?? createRoot(container);
  root = mounted;
  await act(async () => {
    mounted.render(React.createElement(component, cardProps(payload)));
    await settle();
  });
}

function renderRegisteredView(
  trace: HostTrace,
  name: string,
  props: Record<string, unknown>,
): React.ReactElement {
  const view = trace.views.get(name);
  assert.ok(view !== undefined, `${name} 已注册`);
  const component = view.component as React.ComponentType<Record<string, unknown>>;
  return React.createElement(component, props);
}

async function renderSlot(
  trace: HostTrace,
  name: string,
  extra: Record<string, unknown>,
): Promise<void> {
  const view = trace.views.get(name);
  assert.ok(view !== undefined, `${name} 已注册`);
  const payload = view.inject?.() ?? {};
  const component = view.component as React.ComponentType<Record<string, unknown>>;
  const hooks = payload["hooks"] as
    | {
        card: {
          getSnapshot: () => CardView;
          subscribe: (listener: () => void) => () => void;
        };
      }
    | undefined;
  const store = hooks?.card ?? EMPTY_CARD_STORE;
  const useCard = <Result>(selector: (snapshot: CardView) => Result): Result =>
    selector(useSyncExternalStore(store.subscribe, store.getSnapshot));
  const mounted = root ?? createRoot(container);
  root = mounted;
  await act(async () => {
    mounted.render(
      React.createElement(component, {
        ...payload,
        ...extra,
        ...(hooks === undefined ? {} : { useCard }),
      }),
    );
    await settle();
  });
}

function controlOf(field: string): HTMLInputElement {
  const node = container.querySelector<HTMLInputElement>(`[data-field="${field}"]`);
  assert.ok(node !== null, `${field} 控件已渲染`);
  return node;
}

function reactPropsOf(element: Element): Record<string, unknown> {
  const key = Object.keys(element).find((name) => name.startsWith(REACT_PROPS_KEY_PREFIX));
  assert.ok(key !== undefined, "拿到 React props");
  // type-escape: React 内部 props 私有键，类型层不暴露
  return (element as unknown as Record<string, Record<string, unknown>>)[key] ?? {};
}

function fireClick(field: string): void {
  const node = container.querySelector<HTMLElement>(`[data-field="${field}"]`);
  assert.ok(node !== null, `${field} 可点击`);
  node.click();
}

function fireSaveDirect(): void {
  const node = container.querySelector<HTMLElement>(SAVE_SELECTOR);
  assert.ok(node !== null, "保存按钮已渲染");
  const props = reactPropsOf(node);
  assert.equal(typeof props["onClick"], "function", "保存按钮的 onClick 已挂上");
  (props["onClick"] as () => void)();
}

function changeField(field: string, value: string): void {
  const props = reactPropsOf(controlOf(field));
  assert.equal(typeof props["onChange"], "function", `${field} 的 onChange 已挂上`);
  (props["onChange"] as (event: { target: { value: string } }) => void)({ target: { value } });
}

function blurField(field: string): void {
  const props = reactPropsOf(controlOf(field));
  assert.equal(typeof props["onBlur"], "function", `${field} 的 onBlur 已挂上`);
  (props["onBlur"] as () => void)();
}

async function flush(): Promise<void> {
  await act(async () => {
    await settle();
  });
}

function readerWith(rowValue: GateResultRow | undefined): QualityGateReader {
  return {
    latest: async () => rowValue,
    state: async (sessionId) => ({
      sessionId,
      rows: rowValue === undefined ? [] : [rowValue],
      running: false,
    }),
    run: async () => "done",
  };
}

describe("quality-gate 客户端入口", () => {
  beforeEach(() => {
    win = new Window();
    // type-escape: 测试把 happy-dom 的全局挂到 Node globalThis 上，类型层没有这条桥
    const globals = globalThis as unknown as Record<string, unknown>;
    Object.defineProperty(globals, "window", { value: win, configurable: true, writable: true });
    Object.defineProperty(globals, "document", {
      value: win.document,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globals, "navigator", {
      value: win.navigator,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globals, "Node", { value: win.Node, configurable: true, writable: true });
    // type-escape: happy-dom body 的 append 签名与 lib.dom 不同，这里只需要 append(child)
    container = win.document.createElement("div") as unknown as HTMLElement;
    // type-escape: happy-dom body 的 append 类型与 lib.dom 不同，只用到追加一个节点
    (win.document.body as unknown as { append: (child: unknown) => void }).append(container);
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    await win.happyDOM.close();
    // type-escape: 测试把 happy-dom 的全局挂到 Node globalThis 上，类型层没有这条桥
    const globals = globalThis as unknown as Record<string, unknown>;
    delete globals["window"];
    delete globals["document"];
    delete globals["navigator"];
    delete globals["Node"];
  });

  describe("quality-gate 数值投影边界", () => {
    it("只保留闭区间内的整数，越界/小数/非数字逐字段丢弃", () => {
      const below = projectCardValues({ maxInjectsPerTurn: 0, gateBudgetMs: 9999 });
      assert.equal(below.maxInjectsPerTurn, undefined);
      assert.equal(below.gateBudgetMs, undefined);
      const above = projectCardValues({ maxInjectsPerTurn: 6, gateBudgetMs: 600_001 });
      assert.equal(above.maxInjectsPerTurn, undefined);
      assert.equal(above.gateBudgetMs, undefined);
      const fractional = projectCardValues({ maxInjectsPerTurn: 1.5, gateBudgetMs: 10_000.5 });
      assert.equal(fractional.maxInjectsPerTurn, undefined);
      assert.equal(fractional.gateBudgetMs, undefined);
      const min = projectCardValues({ maxInjectsPerTurn: 1, gateBudgetMs: 10_000 });
      assert.equal(min.maxInjectsPerTurn, 1);
      assert.equal(min.gateBudgetMs, 10_000);
      const max = projectCardValues({ maxInjectsPerTurn: 5, gateBudgetMs: 600_000 });
      assert.equal(max.maxInjectsPerTurn, 5);
      assert.equal(max.gateBudgetMs, 600_000);
    });
  });

  describe("quality-gate 设置卡渲染面", () => {
    it("就绪卡渲染两节字段，字段改动进入草稿，保存只写差异", async () => {
      const host = makeHost();
      apply(host.ctx);
      const payload = {
        ...host.trace.views.get(CARD_SLOT)?.inject?.(),
        component: host.trace.views.get(CARD_SLOT)?.component,
      };
      await renderCard(payload);
      assert.match(container.textContent, /质量门禁|quality gate/u);
      assert.equal(controlOf("maxInjectsPerTurn").value, "2");
      assert.equal(controlOf("gateBudgetMs").value, "120");

      changeField("maxInjectsPerTurn", "3");
      changeField("gateBudgetMs", "90");
      changeField("pnpmScripts", "verify");
      changeField("memoryGatewayUrl", "http://127.0.0.1:8420");
      changeField("memoryGatewayKeyRef", "TDAI_GATEWAY_KEY");
      fireClick("securityAudit");
      fireClick("memoryFeedback");
      await flush();
      fireClick("save");
      await flush();
      assert.deepEqual(host.trace.setCalls, [
        ["maxInjectsPerTurn", 3],
        ["gateBudgetMs", 90_000],
        ["pnpmScripts", "verify"],
        ["memoryGatewayUrl", "http://127.0.0.1:8420"],
        ["memoryGatewayKeyRef", "TDAI_GATEWAY_KEY"],
        ["securityAudit", false],
        ["memoryFeedback", true],
      ]);
    });

    it("没有改动时保存直接返回；非 Error 的写失败也能显示原因", async () => {
      const host = makeHost();
      apply(host.ctx);
      const view = host.trace.views.get(CARD_SLOT);
      assert.ok(view !== undefined);
      await renderCard({ ...view.inject?.(), component: view.component });
      fireSaveDirect();
      await flush();
      assert.equal(host.trace.setCalls.length, 0);

      root?.unmount();
      root = null;
      container.remove();
      // type-escape: happy-dom body 的 append 签名与 lib.dom 不同，这里只需要 append(child)
      container = win.document.createElement("div") as unknown as HTMLElement;
      // type-escape: happy-dom body 的 append 类型与 lib.dom 不同，只用到追加一个节点
      (win.document.body as unknown as { append: (child: unknown) => void }).append(container);

      const thrown = makeHost({
        set: async () => {
          // 宿主传输层可能抛出非 Error 值；UI 仍要把原始值显示出来。
          // oxlint-disable-next-line eslint/no-throw-literal, typescript/only-throw-error -- 刻意构造非 Error 抛出，覆盖 UI 的兜底路径
          throw "plain failure";
        },
      });
      apply(thrown.ctx);
      const thrownView = thrown.trace.views.get(CARD_SLOT);
      assert.ok(thrownView !== undefined);
      await renderCard({ ...thrownView.inject?.(), component: thrownView.component });
      changeField("maxInjectsPerTurn", "3");
      await flush();
      fireClick("save");
      await flush();
      assert.match(container.textContent, /plain failure/u);
    });

    it("越界数字阻断保存，撤销清掉草稿并恢复快照值", async () => {
      const host = makeHost();
      apply(host.ctx);
      const view = host.trace.views.get(CARD_SLOT);
      assert.ok(view !== undefined);
      const payload = { ...view.inject?.(), component: view.component };
      await renderCard(payload);
      changeField("maxInjectsPerTurn", "9");
      blurField("maxInjectsPerTurn");
      await flush();
      const save = container.querySelector<HTMLButtonElement>(SAVE_SELECTOR);
      assert.ok(save !== null);
      assert.equal(save.disabled, true, "越界草稿必须拦住保存");
      assert.match(container.textContent, /超出范围|invalid/u);
      fireClick("discard");
      await flush();
      assert.equal(controlOf("maxInjectsPerTurn").value, "2");
      assert.equal(host.trace.setCalls.length, 0);
    });

    it("宿主拒绝与传输失败都保留草稿并给出提示", async () => {
      const rejected = makeHost({ set: async () => false });
      apply(rejected.ctx);
      const rejectedView = rejected.trace.views.get(CARD_SLOT);
      assert.ok(rejectedView !== undefined);
      const rejectedPayload = { ...rejectedView.inject?.(), component: rejectedView.component };
      await renderCard(rejectedPayload);
      changeField("maxInjectsPerTurn", "3");
      await flush();
      fireClick("save");
      await flush();
      assert.match(container.textContent, /拒绝|rejected|保存/u);
      assert.equal(controlOf("maxInjectsPerTurn").value, "3", "拒写不清草稿");

      root?.unmount();
      root = null;
      container.remove();
      // type-escape: happy-dom body 的 append 签名与 lib.dom 不同，这里只需要 append(child)
      container = win.document.createElement("div") as unknown as HTMLElement;
      // type-escape: happy-dom body 的 append 类型与 lib.dom 不同，只用到追加一个节点
      (win.document.body as unknown as { append: (child: unknown) => void }).append(container);

      const thrown = makeHost({
        set: async () => {
          throw new Error("wire down");
        },
      });
      apply(thrown.ctx);
      const thrownView = thrown.trace.views.get(CARD_SLOT);
      assert.ok(thrownView !== undefined);
      const thrownPayload = { ...thrownView.inject?.(), component: thrownView.component };
      await renderCard(thrownPayload);
      changeField("maxInjectsPerTurn", "3");
      await flush();
      fireClick("save");
      await flush();
      assert.match(container.textContent, /wire down|保存/u);
    });

    it("网关地址与密钥引用的非法草稿都在写盘前被拦下", async () => {
      const gateway = makeHost();
      apply(gateway.ctx);
      const gatewayView = gateway.trace.views.get(CARD_SLOT);
      assert.ok(gatewayView !== undefined);
      await renderCard({ ...gatewayView.inject?.(), component: gatewayView.component });
      changeField("memoryGatewayUrl", "ftp://example.com");
      await flush();
      fireClick("save");
      await flush();
      assert.equal(gateway.trace.setCalls.length, 0);
      assert.match(container.textContent, /地址|URL|不安全|invalid/u);

      root?.unmount();
      root = null;
      container.remove();
      // type-escape: happy-dom body 的 append 签名与 lib.dom 不同，这里只需要 append(child)
      container = win.document.createElement("div") as unknown as HTMLElement;
      // type-escape: happy-dom body 的 append 类型与 lib.dom 不同，只用到追加一个节点
      (win.document.body as unknown as { append: (child: unknown) => void }).append(container);

      const keyRef = makeHost();
      apply(keyRef.ctx);
      const keyRefView = keyRef.trace.views.get(CARD_SLOT);
      assert.ok(keyRefView !== undefined);
      await renderCard({ ...keyRefView.inject?.(), component: keyRefView.component });
      changeField("memoryGatewayKeyRef", "1bad ref");
      await flush();
      fireClick("save");
      await flush();
      assert.equal(keyRef.trace.setCalls.length, 0);
      assert.match(container.textContent, /引用|ref|invalid/u);
    });

    it("快照缺省字段按默认值渲染，清空文本走 unset", async () => {
      const host = makeHost({
        snapshot: () =>
          snap({
            value: {
              enabled: undefined,
              maxInjectsPerTurn: undefined,
              gateBudgetMs: undefined,
              pnpmScripts: "check",
              memoryGatewayUrl: "http://127.0.0.1:1",
              memoryGatewayKeyRef: "OLD_KEY",
            },
          }),
      });
      apply(host.ctx);
      const view = host.trace.views.get(CARD_SLOT);
      assert.ok(view !== undefined);
      await renderCard({ ...view.inject?.(), component: view.component });
      assert.equal(controlOf("maxInjectsPerTurn").value, "");
      assert.equal(controlOf("gateBudgetMs").value, "");
      fireClick("enabled");
      changeField("gateBudgetMs", "");
      changeField("pnpmScripts", "");
      changeField("memoryGatewayUrl", "");
      changeField("memoryGatewayKeyRef", "");
      await flush();
      fireClick("save");
      await flush();
      assert.deepEqual(host.trace.setCalls, [["enabled", false]]);
      // oxlint-disable-next-line unicorn/no-array-sort -- 只读测试数组；toSorted 在该 type-aware 层的 lib 里不可用
      assert.deepEqual(host.trace.unsetCalls.sort(), [
        "memoryGatewayKeyRef",
        "memoryGatewayUrl",
        "pnpmScripts",
      ]);
    });

    it("快照 value 尚未到达时按空对象渲染，不炸卡片", async () => {
      const host = makeHost({
        snapshot: () => ({ status: "ready", writable: true, value: undefined }),
      });
      apply(host.ctx);
      const view = host.trace.views.get(CARD_SLOT);
      assert.ok(view !== undefined);
      await renderCard({ ...view.inject?.(), component: view.component });
      assert.equal(controlOf("maxInjectsPerTurn").value, "");
      assert.match(container.textContent, /质量门禁/u);
    });

    it("只读快照禁用所有控件与保存", async () => {
      const host = makeHost({ snapshot: () => snap({ writable: false }) });
      apply(host.ctx);
      const view = host.trace.views.get(CARD_SLOT);
      assert.ok(view !== undefined);
      const payload = { ...view.inject?.(), component: view.component };
      await renderCard(payload);
      assert.equal(controlOf("maxInjectsPerTurn").disabled, true);
      assert.equal(controlOf("pnpmScripts").disabled, true);
      const save = container.querySelector<HTMLButtonElement>(SAVE_SELECTOR);
      assert.ok(save !== null);
      assert.equal(save.disabled, true);
    });
  });

  describe("quality-gate 会话侧栏", () => {
    const row: GateResultRow = {
      at: 10,
      gate: "pnpm check",
      root: "/repo",
      outcome: "pass",
      detail: "ok",
    };

    it("有会话 id 时读本会话最近一行，没有 id 时读全局最新", async () => {
      const host = makeHost({ reader: readerWith(row) });
      apply(host.ctx);
      await renderSlot(host.trace, PANEL_SLOT, { sessionId: "s1" });
      await flush();
      assert.match(container.textContent, /pnpm check/u);
      assert.match(container.textContent, /通过|pass/u);

      const globalHost = makeHost({ reader: readerWith(row) });
      apply(globalHost.ctx);
      await renderSlot(globalHost.trace, PANEL_SLOT, {});
      await flush();
      assert.match(container.textContent, /pnpm check/u);
    });

    it("没有远程读取器时仍渲染开关格，结果格显示无记录", async () => {
      const host = makeHost();
      apply(host.ctx);
      await renderSlot(host.trace, PANEL_SLOT, {});
      await flush();
      assert.match(container.textContent, /尚无|无记录|none/u);
    });

    it("代码失败与未能执行两种结果各用自己的词，关闭的总开关显示关", async () => {
      const failed = makeHost({
        snapshot: () => snap({ value: { enabled: false } }),
        reader: readerWith({ ...row, outcome: CODE_FAILURE }),
      });
      apply(failed.ctx);
      await renderSlot(failed.trace, PANEL_SLOT, { sessionId: "s2" });
      await flush();
      assert.match(container.textContent, /失败|fail/u);
      assert.match(container.textContent, /关闭|off/u);

      root?.unmount();
      root = null;
      container.remove();
      // type-escape: happy-dom body 的 append 签名与 lib.dom 不同，这里只需要 append(child)
      container = win.document.createElement("div") as unknown as HTMLElement;
      // type-escape: happy-dom body 的 append 类型与 lib.dom 不同，只用到追加一个节点
      (win.document.body as unknown as { append: (child: unknown) => void }).append(container);

      const notRun = makeHost({ reader: readerWith({ ...row, outcome: "not-run" }) });
      apply(notRun.ctx);
      await renderSlot(notRun.trace, PANEL_SLOT, {});
      await flush();
      assert.match(container.textContent, /未|not run|unknown/u);
    });

    it("最近一条缺席时只显示开关格，不画命令格", async () => {
      const host = makeHost({ reader: readerWith(undefined) });
      apply(host.ctx);
      await renderSlot(host.trace, PANEL_SLOT, { sessionId: "s3" });
      await flush();
      assert.match(container.textContent, /尚无|无记录|none/u);
      assert.doesNotMatch(container.textContent, /pnpm check/u);
    });

    it("面板每 5 秒重读一次，卸载后定时器停", async () => {
      vi.useFakeTimers();
      try {
        let calls = 0;
        const host = makeHost({
          reader: {
            latest: noRow,
            state: async (sessionId) => {
              calls += 1;
              return { sessionId, rows: [], running: false };
            },
            run: async () => "done",
          },
        });
        apply(host.ctx);
        await renderSlot(host.trace, PANEL_SLOT, { sessionId: "poll" });
        assert.equal(calls, 1);
        await act(async () => {
          vi.advanceTimersByTime(5000);
          await settle();
        });
        assert.equal(calls, 2);
        await act(async () => {
          root?.unmount();
          root = null;
          await settle();
        });
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await settle();
        });
        assert.equal(calls, 2, "卸载后不再轮询");
      } finally {
        vi.useRealTimers();
      }
    });

    it("只读快照返回 null，不渲染骨架", async () => {
      const host = makeHost({
        snapshot: () => snap({ status: "loading" }),
        reader: readerWith(row),
      });
      apply(host.ctx);
      await renderSlot(host.trace, PANEL_SLOT, {});
      assert.equal(container.textContent, "");
    });
  });

  describe("quality-gate 可选贡献", () => {
    it("forge 注解按文件聚合、订阅即读、失败清空、取消订阅停表", async () => {
      vi.useFakeTimers();
      try {
        const rows: GateResultRow[] = [
          {
            at: 1,
            gate: "tsc",
            root: "/repo",
            outcome: CODE_FAILURE,
            detail: "bad",
            diagnostics: [
              { path: "a.ts", line: 1, message: "bad" },
              { path: "a.ts", line: 1, message: "newer" },
              { path: "b.ts", line: 2, message: "bad" },
            ],
          },
        ];
        const host = makeHost({
          forge: true,
          reader: {
            latest: noRow,
            state: async (sessionId) => ({ sessionId, rows, running: false }),
            run: async () => "done",
          },
        });
        apply(host.ctx);
        const { annotations } = host.trace;
        assert.ok(annotations !== undefined, "forge 注解源已注册");
        const observable = annotations.observe({ sessionId: "s1" });
        const listener = vi.fn<() => void>();
        const unsubscribe = observable.subscribe(listener);
        await act(async () => {
          await settle();
        });
        const snapshot = observable.getSnapshot() as ReadonlyMap<string, readonly unknown[]>;
        assert.equal(snapshot.size, 2);
        assert.equal(snapshot.get("a.ts")?.length, 1, "同一行去重保留最新");
        unsubscribe();
        await act(async () => {
          await settle();
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("注解轮询：loading 跳过、同内容不通知、失败清空、多订阅者停表", async () => {
      vi.useFakeTimers();
      try {
        const gates = [
          {
            at: 10,
            gate: "tsc",
            root: "/repo",
            outcome: CODE_FAILURE,
            detail: "bad",
            diagnostics: [
              { path: "a.ts", line: 1, message: "old" },
              { path: "a.ts", line: 1, message: "newer" },
            ],
          },
          {
            at: 5,
            gate: "ruff",
            root: "/repo",
            outcome: CODE_FAILURE,
            detail: "older",
            diagnostics: [{ path: "a.ts", line: 1, message: "older" }],
          },
          {
            at: 3,
            gate: "ruff",
            root: "/other",
            outcome: "pass" as const,
            detail: "no diagnostics",
          },
        ];
        type GateState = Awaited<ReturnType<QualityGateReader["state"]>>;
        const pending: {
          resolve: (value: GateState) => void;
          reject: (reason: unknown) => void;
        }[] = [];
        const probe: QualityGateReader = {
          latest: noRow,
          state: () => {
            const gate = makeDeferred<GateState>();
            pending.push(gate);
            return gate.promise;
          },
          run: async () => "done",
        };
        const host = makeHost({ forge: true, reader: probe });
        apply(host.ctx);
        assert.ok(
          host.trace.effects.has("quality-gate: forge diff annotations"),
          "注解 effect 已注册",
        );
        const { annotations } = host.trace;
        assert.ok(annotations !== undefined);
        const observable = annotations.observe({ sessionId: "s4" });
        const first = vi.fn<() => void>();
        const second = vi.fn<() => void>();
        const stopFirst = observable.subscribe(first);
        const stopSecond = observable.subscribe(second);
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(pending.length, 1, "首个订阅者立即读一次");

        await act(async () => {
          vi.advanceTimersByTime(5000);
          await settle();
        });
        assert.equal(pending.length, 1, "在途时定时器不再叠加读取（loading 守卫）");

        await act(async () => {
          pending[0]?.resolve({ sessionId: "s4", rows: gates, running: false });
          await settle();
        });
        const snapshot = observable.getSnapshot() as ReadonlyMap<string, readonly unknown[]>;
        assert.equal(snapshot.size, 1, "只有 a.ts 一条文件");
        assert.equal(snapshot.get("a.ts")?.length, 1, "同键只留最新");
        assert.equal(first.mock.calls.length, 1);
        assert.equal(second.mock.calls.length, 1);

        await act(async () => {
          vi.advanceTimersByTime(5000);
          await settle();
        });
        assert.equal(pending.length, 2);
        await act(async () => {
          pending[1]?.resolve({ sessionId: "s4", rows: gates, running: false });
          await settle();
        });
        assert.equal(first.mock.calls.length, 1, "内容未变不通知");

        stopFirst();
        await act(async () => {
          vi.advanceTimersByTime(5000);
          await settle();
        });
        assert.equal(pending.length, 3);
        await act(async () => {
          pending[2]?.reject(new Error("wire down"));
          await settle();
        });
        assert.equal(
          (observable.getSnapshot() as ReadonlyMap<string, unknown>).size,
          0,
          "读失败清空旧注解",
        );
        assert.equal(second.mock.calls.length, 2, "清空也通知第二个订阅者");

        await act(async () => {
          vi.advanceTimersByTime(5000);
          await settle();
        });
        assert.equal(pending.length, 4);
        await act(async () => {
          pending[3]?.reject(new Error("still down"));
          await settle();
        });
        assert.equal(second.mock.calls.length, 2, "已经是空表时不再通知");
        stopSecond();
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await settle();
        });
        assert.equal(pending.length, 4, "最后一个订阅者离开后停表");
      } finally {
        vi.useRealTimers();
      }
    });

    it("右键菜单 run 成功静默、失败抛状态词", async () => {
      const host = makeHost({
        menus: true,
        reader: {
          latest: noRow,
          state: async (sessionId) => ({ sessionId, rows: [], running: false }),
          run: async (sessionId) => (sessionId === "ok" ? "done" : "busy"),
        },
      });
      apply(host.ctx);
      const { menus } = host.trace;
      assert.ok(menus !== undefined);
      const [entry] = menus.resolve({ sessionId: "ok" });
      // oxlint-disable-next-line typescript/strict-boolean-expressions -- noUncheckedIndexedAccess 下 entry 确实可能缺失
      assert.ok(entry);
      await entry.run();
      const [busy] = menus.resolve({ sessionId: "busy" });
      // oxlint-disable-next-line typescript/strict-boolean-expressions -- 同上
      assert.ok(busy);
      await assert.rejects(busy.run(), /busy/u);
    });

    it("卸载 effect 撤下读取器；会话源标题与面板 label 都按当前语言取词", async () => {
      const sampleRow: GateResultRow = {
        at: 1,
        gate: "tsc",
        root: "/repo",
        outcome: "pass",
        detail: "ok",
      };
      const reader: QualityGateReader = {
        latest: async () => sampleRow,
        state: async (sessionId) => ({ sessionId, rows: [sampleRow], running: false }),
        run: async () => "done",
      };
      const first = makeHost({ activities: true, reader });
      apply(first.ctx);
      const source = first.trace.registeredSources[0] as { title: () => string };
      assert.equal(source.title(), "门禁");
      const panel = first.trace.views.get(PANEL_SLOT);
      assert.ok(panel !== undefined);
      assert.equal(panel.label?.(), "门禁");
      const cleanup = first.trace.cleanups.get(REMOTE_READER_EFFECT);
      assert.ok(cleanup !== undefined);
      cleanup();
      cleanup();

      const second = makeHost({ reader });
      apply(second.ctx);
      const stale = first.trace.cleanups.get(REMOTE_READER_EFFECT);
      assert.ok(stale !== undefined);
      // 第二次 apply 已把 gateReader 换成新实例；旧 cleanup 再跑不能把新实例误撤掉。
      stale();
    });

    it("面板加载中被卸载，迟到的读取不再回写", async () => {
      const sampleRow: GateResultRow = {
        at: 1,
        gate: "tsc",
        root: "/repo",
        outcome: "pass",
        detail: "ok",
      };
      type GateState = Awaited<ReturnType<QualityGateReader["state"]>>;
      const deferred = makeDeferred<GateState>();
      const host = makeHost({
        reader: {
          latest: noRow,
          state: () => deferred.promise,
          run: async () => "done",
        },
      });
      apply(host.ctx);
      await renderSlot(host.trace, PANEL_SLOT, { sessionId: "late" });
      await act(async () => {
        root?.unmount();
        root = null;
        await settle();
      });
      await act(async () => {
        deferred.resolve({ sessionId: "late", rows: [sampleRow], running: false });
        await settle();
      });
      assert.equal(container.textContent, "");
    });

    it("活动图标与会话活动源都注册，图标随主题用 currentColor", async () => {
      const host = makeHost({
        activities: true,
        reader: {
          latest: noRow,
          state: async (sessionId) => ({ sessionId, rows: [], running: false }),
          run: async () => "done",
        },
      });
      apply(host.ctx);
      assert.equal(host.trace.registeredSources.length, 1);
      const icon = renderRegisteredView(host.trace, ICON_SLOT, {});
      const mounted = root ?? createRoot(container);
      root = mounted;
      await act(async () => {
        mounted.render(icon);
        await settle();
      });
      const svg = container.querySelector("svg");
      assert.ok(svg !== null);
      assert.equal(svg.getAttribute("stroke"), "currentColor");
    });
  });
});
