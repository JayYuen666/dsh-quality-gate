// 门禁的完整性测试（对应审计项 1–8 的那批回归断言）。
//
// 唯一问题：**一次没跑成 / 出错的检查，会不会被当成通过？** 本文件逐条钉住下来：
//   1. 编辑记录按 sessionId 分开（不同会话不会互相拿走待复查的编辑）；
//   2. 跑检查前按会话解析 sandboxPolicy 并传给 shell（否则沙箱版 executor 用部署级
//      策略、根 = 宿主 cwd → 写沙箱外被拒 → 假的"修这些错"注入 + 污染记忆/lesson-loop）；
//   3. ShellRunResult.sandbox.{denied,runnerFailed,enforcement} 必须被读；
//      SandboxUnavailableError（run 会抛）绝不再落进 catch 报 PASS；
//   4. CollectedOutput.truncated 要标注，并从 spillPath 有界读回**头部**摘录；
//   5. 预算耗尽跳过 → 注入"未执行"说明（host-contract 里另有一条）；
//   6. 准备期抛错（workdir 不存在/spawn 失败）→ 未执行说明，不是通过；
//   7. 只有 ruff.toml 的 Python 工程也要拿到项目根与门禁命令；
//   8. 插件卸载后，异步门禁的闭包不得再注入；会话级 Map 的淘汰要能被观察到。
import { describe, it, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
// 0.1.7 隐式注册共用的测试替身：apply 的第二个参数要的是引用，不是快照。
import { applyGate, schemaDefaults } from "./config-refs.ts";
import { EditAccumulator } from "../lib/accumulator.ts";
import { pushGateFeedback } from "../lib/gateway-feedback.ts";

// 网关推送不触网（真实实现会连 127.0.0.1:8420）；纯函数保留真实现。
vi.mock(import("../lib/gateway-feedback.ts"), async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/gateway-feedback.ts")>();
  return {
    ...actual,
    // 显式类型参数 = 被替身顶掉的那条真实签名（vitest/require-mock-type-parameters）：
    // 参数直接从 actual 上取，替身与 lib/gateway-feedback.ts 的入参不会再漂移。
    pushGateFeedback: vi.fn<(...args: Parameters<typeof actual.pushGateFeedback>) => Promise<void>>(
      () => Promise.resolve(),
    ),
  };
});

/** 还在跑的门禁的 promise：收尾 hook 统一等它们落定再删临时根（迟到的 gate 会撞上已删掉的目录）。 */
const inFlightGates: Promise<unknown>[] = [];

/** 超过会话预算的额外会话数（配合 s-first 共 > 50 → 触发淘汰）。 */
const SESSION_COUNT = 52;

// 夹具的值与期望值（本文件多处复用；host 和 lib 没有导出同名常量，断言不和实现共享字面量）。
/** 项目根下的 npm 清单名。 */
const PKG_JSON = "package.json";
/** 项目根下的 TypeScript 配置名（给出 tsc 这条门禁的必要条件）。 */
const TSCONFIG = "tsconfig.json";
/** 最小可用的 tsconfig 内容（够让 tsc 这条门禁认出它是 TS 项目）。 */
const MINIMAL_TSCONFIG_JSON = '{"compilerOptions":{}}';
/** 项目根下的 pnpm workspace 清单名（上溯时只认这一个名字）。 */
const WORKSPACE_MANIFEST = "pnpm-workspace.yaml";
/** 一条只含 packages 段的 workspace 清单（子包目录用）。 */
const WORKSPACE_PACKAGES_YAML = "packages:\n  - packages/*\n";
/** 沙箱模式：工作区可写（门禁往磁盘写东西时该走的那一档）。 */
const SANDBOX_MODE_WORKSPACE_WRITE = "workspace-write";
/** lesson 总线里"检查没跑成"那一类的 category 期望值。 */
const BUS_CATEGORY_NOT_RUN = "gate-not-run";
/** 「总线按 not-run 上报」这条断言消息（多处复用，避免重复字面量）。 */
const BUS_NOT_RUN_MESSAGE = "总线按 not-run 上报";
/** ruff 这条门禁的命令文本期望值（多个 Python 根的用例共用）。 */
const RUFF_CHECK_CMD = "ruff check .";

interface SandboxFacts {
  mode: "read-only" | "workspace-write" | "danger-full-access";
  denied: boolean;
  enforcement?: "full" | "partial";
  runnerFailed?: boolean;
}

/** 单流捕获输出：truncated 必填——host 读的是 harness CollectedOutput 的必选字段，
 *  mock 里省掉它会把"未截断"悄悄变成"已截断"（`!undefined === true`），测试会漏报。 */
interface Stream {
  text: string;
  truncated: boolean;
  spillPath?: string;
}

interface RunResult {
  exitCode: number | null;
  signal?: string | null;
  stdout: Stream;
  stderr: Stream;
  timedOut?: boolean;
  aborted?: boolean;
  sandbox?: SandboxFacts;
}

interface Spec {
  command: string;
  workdir?: string;
  timeoutMs?: number;
  stdoutMaxBytes?: number;
  signal?: AbortSignal;
  sandboxPolicy?: { mode: string; workspaceRoot: string; sessionId?: string };
}

interface Report {
  category: string;
  detail: string;
  evidence: Record<string, unknown>;
}

/** 本次 fire 交进来的 agent.session（观察接口替身的日志来源，见下面 mock 的 on）。 */
let firedSession: unknown;

/** 观察接口释放器的替身：本文件多数用例不数释放次数，只需要这一位在场上。 */
function noopDispose(): void {
  void 0;
}

/**
 * 观察面替身的交付：读 fired session 上夹具挂的那份日志与 fork 切点（**只有测试侧**读
 * fixtureEvents——生产侧已改走官方 ctx.sessionQuery.observeSession，见 host.ts 的
 * SessionQueryFace）。返回类型刻意留 unknown，好让被测代码自己那句数组判断和"交回来的不是数组"那一档
 * 照样能走到。
 */
function observationOfFiredSession(): {
  data: { readEvents: () => Promise<unknown> };
  inheritedEventCount: number | undefined;
  [Symbol.dispose]: () => void;
} {
  const session = firedSession as
    | { fixtureEvents?: (from?: number) => unknown; inheritedEventCount?: number | undefined }
    | undefined;
  const raw = typeof session?.fixtureEvents === "function" ? session.fixtureEvents(0) : [];
  // 刻意**不**在这里补默认值：夹具没挂 fork 切点时就这样返回 undefined，让被测代码自己那句
  // `observation.inheritedEventCount ?? 0` 的兜底分支真的被走到（在这里替它补默认值，就等于把
  // 那条分支从覆盖率与语义上一起抹掉）。
  const cut = session?.inheritedEventCount;
  return {
    data: { readEvents: async () => raw },
    inheritedEventCount: cut,
    [Symbol.dispose]: noopDispose,
  };
}

interface MockCtx {
  /** `reflect.provide` 写、`get` 读的同一张服务表（单实例锁就落在它里面）。 */
  provided: Record<string, unknown>;
  value: Record<string, unknown>;
  handlers: Record<string, (payload: unknown) => void>;
  followupCalls: { id: string; content: { text: string }[] }[];
  specs: Spec[];
  /** shell.execute().result() 的返回（shellRunError 在则改抛）。 */
  result: RunResult;
  shellRunError: Error | undefined;
  /** settings.describe() 抛出的异常（0.1.7 里插件侧唯一会失败的宿主读）；缺省 = 不抛。 */
  describeError: Error | undefined;
  /** ctx.sandboxPolicy：undefined = 组合里是非沙箱 executor。 */
  sandboxPolicy: ((request: unknown) => unknown) | undefined;
  policyRequests: unknown[];
  /** ctx.credentials：记忆反馈的 key 解析处（undefined = 组合里没装凭据服务）。 */
  credentials: { resolve: (ref: string) => Promise<{ value: string } | undefined> } | undefined;
  reports: Report[];
  /** effect 工厂交回的 disposer（与注册同序）。返回类型收 unknown：卸载封口
   *  disposer 交回 **Promise**（cordis 卸载会 await 它，fiber.d.ts）。 */
  effects: (() => unknown)[];
  /** 本插件 fiber 的替身（configure 的 owner 断言用）。 */
  fiber: unknown;
  /** 0.1.7 的 settings 面：register/get 已被宿主移除，只剩页面策略 + 跨命名空间读。 */
  settings: {
    configure: (presentation: { auto?: boolean }, owner?: unknown) => () => void;
    describe: () => { ns: string; value: unknown }[];
  };
  /** ctx.inject(deps, fn)：cordis 立即用带齐依赖的子上下文回调一次。 */
  inject: (deps: readonly string[], attach: (child: unknown) => void) => void;
  get: (name: string) => unknown;
  /** cordis 的注册口：单实例锁走它。替身复刻真语义——写进**同一张服务表**（`get` 读的就是它）
   *  且重复注册抛错；只写不读的替身会让"第二份让路"这条判据在单测里永远看不见。 */
  reflect?: { provide: (name: string, value?: unknown) => unknown };
  /**
   * 官方事件读取接口（ctx.sessionQuery.observeSession）的测试替身。返回 fired session 那份日志切片，
   * 游标由生产侧自己切；模拟"未装配"就 delete ctx.sessionQuery，模拟"拒绝/非数组交付"
   * 就整个换掉本字段。
   */
  sessionQuery?: {
    observeSession: (id: string) => Promise<{
      data: { readEvents: () => Promise<unknown> };
      inheritedEventCount: number | undefined;
      [Symbol.dispose]: () => void;
    }>;
  };
  on: (event: string, handler: (payload: unknown) => unknown) => void;
  effect: (fn: () => (() => void) | undefined) => void;
  shell: {
    resolve: (spec: Spec) => Spec;
    /** 0.1.7 唯一执行入口：结果走前台投影 handle.result()。 */
    execute: (spec: Spec) => Promise<{ result: () => Promise<RunResult> }>;
  };
}

function makeCtx(): MockCtx {
  const ctx: MockCtx = {
    value: {
      enabled: true,
      maxInjectsPerTurn: 2,
      gateBudgetMs: 60_000,
      memoryFeedback: true,
      // 记忆反馈配置齐备：这样"不得污染记忆环"的断言是真的在拦推送，而不是被
      // "地址未配置"的前置降级顺手挡掉（那种绿是假的）。
      memoryGatewayUrl: "https://gateway.test:8420",
      memoryGatewayKeyRef: "TDAI_GATEWAY_KEY",
      pnpmScripts: "",
      // 非 volatile 的部署级设置：resolve 交普通值（refsOf 按 meta.volatile 区分形状）
      maxRootDepth: 10,
      gateStdoutMaxBytes: 65_536,
      securityAudit: false,
    },
    handlers: {},
    followupCalls: [],
    specs: [],
    result: {
      exitCode: 1,
      stdout: { text: "error TS2345: first is the root cause", truncated: false },
      stderr: { text: "", truncated: false },
    },
    shellRunError: undefined,
    describeError: undefined,
    sandboxPolicy: undefined,
    policyRequests: [],
    credentials: {
      async resolve() {
        return { value: "tok-from-credentials" };
      },
    },
    provided: {},
    reports: [],
    effects: [],
    fiber: { id: "quality-gate-fiber" },
    settings: {
      configure: () => () => {
        void 0;
      },
      // 跨命名空间读（语言）：本文件的用例都不关心语言 → 空表 = 没有任何条目被投影。
      describe: () => {
        if (ctx.describeError !== undefined) {
          throw ctx.describeError;
        }
        return [];
      },
    },
    inject: (_deps, attach) => {
      attach(ctx);
    },
    sessionQuery: {
      observeSession: async () => observationOfFiredSession(),
    },
    reflect: {
      provide: (name: string, value?: unknown): unknown => {
        if (Object.hasOwn(ctx.provided, name)) {
          throw new Error(`service "${name}" has been registered`);
        }
        ctx.provided[name] = value;
        return (): void => {
          ctx.provided[name] = undefined;
        };
      },
    },
    get(name) {
      // 单一 return（consistent-return）：默认取属性即覆盖 shell / 未注册服务的 undefined。
      if (Object.hasOwn(ctx.provided, name)) {
        return ctx.provided[name];
      }
      // type-escape: 替身镜像 cordis ctx.get 的下标语义，公开类型里没有按属性名取值这一面
      let service: unknown = (ctx as unknown as Record<string, unknown>)[name];
      if (name === "sandboxPolicy" && ctx.sandboxPolicy !== undefined) {
        const resolve = ctx.sandboxPolicy;
        service = {
          resolve: (request: unknown): unknown => {
            ctx.policyRequests.push(request);
            return resolve(request);
          },
        };
      } else if (name === "lessonLoop") {
        service = {
          report: (input: Report): void => {
            ctx.reports.push(input);
          },
        };
      }
      return service;
    },
    on(event, handler) {
      // 记下这次 fire 的是哪个 agent.session，好让观察用的替身返回夹具自己挂的日志
      // （**只有测试侧**读它；生产侧不读该夹具字段）。
      ctx.handlers[event] = (payload: unknown) => {
        // 载荷必是宿主交出的事件对象（类型声明里已投影为非空），故首段不加 `?.`；
        // `agent` 是可缺字段，那一段守卫保留。
        firedSession = (payload as { agent?: { session?: unknown } }).agent?.session;
        // 生产侧监听器是 async：把它交回的 promise 登记下来，收尾 hook 统一等收敛。
        // 不等就在 afterEach 里删掉临时根，晚到的 gate 会对着已删目录跑完并继续走
        // followup / report / console —— 既是 flaky 源，也会串到下一条用例。
        const running: unknown = handler(payload);
        if (running instanceof Promise) {
          inFlightGates.push(running);
        }
      };
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") {
        ctx.effects.push(cleanup);
      }
    },
    shell: {
      resolve(spec) {
        ctx.specs.push(spec);
        return spec;
      },
      async execute() {
        if (ctx.shellRunError !== undefined) {
          throw ctx.shellRunError;
        }
        return { result: async () => ctx.result };
      },
    },
  };
  return ctx;
}

const scratch: string[] = [];

/** 真 TS 项目根（package.json + tsconfig.json + a.ts）。 */
function makeProject(name: string): string {
  const root = path.join(
    tmpdir(),
    `qg-int-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, PKG_JSON), '{"name":"t","scripts":{"check":"tsc"}}');
  writeFileSync(path.join(root, TSCONFIG), '{"compilerOptions":{},"include":["a.ts"]}');
  writeFileSync(path.join(root, "a.ts"), "export const x = 1\n");
  scratch.push(root);
  return root;
}

/** 工作区里子包的相对目录名（上溯用例共用的布局）。 */
const PACKAGES_DIR = "packages";
/** 子包目录名（其 package.json 的 name 与目录同名）。 */
const SUB_PACKAGE = "foo";
/** 外层 workspace 根的 package.json：刻意不声明 check 脚本（给不出门禁命令的那一档）。 */
const WORKSPACE_PKG_NO_CHECK = JSON.stringify({ name: "ws" });

/** 只有 ruff.toml 的 Python 根：这类根拿不到就等于整片门禁都漏掉了（MANIFESTS 登记 ruff.toml 就是为这一条）。 */
function makeRuffProject(name: string): string {
  const root = path.join(
    tmpdir(),
    `qg-ruff-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "ruff.toml"), "line-length = 100\n");
  writeFileSync(path.join(root, "a.py"), "x = 1\n");
  scratch.push(root);
  return root;
}

/** 只有 pyproject.toml 的 Python 根：内容由用例给出（有没有 ruff 段是这里判断的分界）。 */
function makePyprojectProject(name: string, pyproject: string): string {
  const root = path.join(
    tmpdir(),
    `qg-pyproj-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "pyproject.toml"), pyproject);
  writeFileSync(path.join(root, "a.py"), "x = 1\n");
  scratch.push(root);
  return root;
}

const editEvent = (file: string): unknown => ({
  type: "tool/call",
  data: { name: "edit", arguments: JSON.stringify({ file_path: file }) },
});

const fileIn = (root: string, name = "a.ts"): string => path.join(root, name);

/** 往某会话的事件日志追加一条编辑事件（日志数组由用例给，故不捕外层状态）。 */
const pushEdit = (log: unknown[], file: string): void => {
  log.push(editEvent(file));
};

function applyWith(ctx: MockCtx): void {
  applyGate(ctx, ctx.value);
}

/** 根会话 agent mock：header 由宿主保证存在（本包按必读取用）。 */
function makeAgent(
  owner: MockCtx,
  sessionId: string,
  log: unknown[],
  header: Record<string, unknown> = {},
): {
  session: {
    id: string;
    header: Record<string, unknown>;
    fixtureEvents: (from?: number) => unknown[];
  };
  status: string;
  inbox: { nextTurn?: unknown[]; nextStep?: unknown[] };
  followup: (message: unknown) => void;
} {
  return {
    session: {
      id: sessionId,
      header,
      fixtureEvents: (from?: number) => log.slice(from ?? 0),
    },
    status: "running",
    inbox: { nextTurn: [], nextStep: [] },
    // followup 必须绑定**自己这个 ctx**：读模块级"当前 ctx"时，上一条用例残留在飞的
    // gate 一旦晚到，就会把注入推进下一条用例的 followupCalls —— 而本文件大量用
    // assert.equal(followupCalls.length, …) 做反向断言，那种串台会直接造成时有时无的错误结果。
    followup(message: unknown) {
      owner.followupCalls.push(message as { id: string; content: { text: string }[] });
    },
  };
}

function stop(ctx: MockCtx, agent: unknown, turn = 1, signal?: AbortSignal): void {
  const payload: Record<string, unknown> = { agent, turn };
  if (signal !== undefined) {
    payload["signal"] = signal;
  }
  ctx.handlers["agent/turn-stopping"]!(payload);
}

/** 一次回合结束：会话 + 若干编辑事件（拆开设参，避免四层嵌套调用）。 */
function stopEdits(
  ctx: MockCtx,
  sessionId: string,
  files: string[],
  header: Record<string, unknown> = {},
  turn = 1,
): ReturnType<typeof makeAgent> {
  const log = files.map((file) => editEvent(file));
  const agent = makeAgent(ctx, sessionId, log, header);
  stop(ctx, agent, turn);
  return agent;
}

function injectedText(ctx: MockCtx, index = 0): string {
  const chunks = ctx.followupCalls[index]?.content ?? [];
  return chunks.map((chunk) => chunk.text).join("");
}

/** 收集 console.warn/info/error（断言可观测性，且不刷屏真实输出）。 */
function capture(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const record = (...args: unknown[]): void => {
    lines.push(args.join(" "));
  };
  const originals = { warn: console.warn, info: console.info, error: console.error };
  console.warn = record;
  console.info = record;
  console.error = record;
  return {
    lines,
    restore: () => {
      console.warn = originals.warn;
      console.info = originals.info;
      console.error = originals.error;
    },
  };
}

/** 检查服务是否齐备那条用例：记录 ctx 成员被调用的顺序（条件不满足时必须为空）。 */
const guardCalls: string[] = [];

/** settledWithin 的定时器哨兵：race 先落地的是它 ⇒ target 仍在飞。模块级唯一 symbol，
 *  任何被测 promise 的 fulfilled 值都不可能与它全等。 */
const STILL_PENDING = Symbol("settledWithin: 时限内未收敛");

/** 在 15ms 时限内 promise 是否已收敛（false = 仍在飞）：quiescence 断言用的探测点。 */
async function settledWithin(target: Promise<unknown>): Promise<boolean> {
  // 直接 race target 本体，而不是 `target.then(() => true)` 的中转：
  //  - target 先 fulfilled → await 拿到它的值（非哨兵）→ true；定时器先落地 → false；
  //  - target **拒绝**时 await 就地抛出**同一个 rejection**，与 Promise.race 的旧行为逐位一致
  //    （用例正是靠这条通路看到卸载/批次里冒出来的拒绝原因，不能被 catch 吞成 false）。
  const winner = await Promise.race([target, sleep(15, STILL_PENDING)]);
  return winner !== STILL_PENDING;
}

/**
 * 服务齐备时用的最小 ctx 模板（放在模块级：不捕获外层变量，每条用例现造一份，避免互相污染）。
 * 形状 = 0.1.7 的实际调用顺序：inject → (子上下文)effect → settings.configure，然后
 * on 注册回合监听，最后 effect 挂卸载封口。
 */
function armedCtx(): Record<string, unknown> {
  const ctx: Record<string, unknown> = {
    fiber: { id: "quality-gate-fiber" },
    settings: {
      configure: () => {
        guardCalls.push("configure");
        return () => {
          void 0;
        };
      },
      describe: () => {
        guardCalls.push("describe");
        return [];
      },
    },
    inject: (_deps: readonly string[], attach: (child: unknown) => void) => {
      guardCalls.push("inject");
      attach(ctx);
    },
    get: () => {
      guardCalls.push("get");
    },
    on: () => {
      guardCalls.push("on");
    },
    effect: (fn: () => (() => void) | undefined) => {
      guardCalls.push("effect");
      fn();
    },
  };
  return ctx;
}

describe("quality-gate门禁的完整性", () => {
  // 全文件共用的收尾（临时项目根清理 + 网关推送计数清零）：本文件所有用例都在这个
  // describe 里，故 hook 放在它的第一行——生命周期与放在模块顶层逐位一致
  // （afterEach 对每条用例生效），但满足了「hook 必须写在 describe 里」这条结构要求。
  afterEach(async () => {
    // 先等还在跑的门禁落定，再删临时根：本文件很多用例用固定 sleep 等异步的门禁，慢机器和 CI 上
    // 迟到的 gate 会在 rmSync 之后才跑（workdir 已不存在），并继续走 followup / report /
    // console —— 日志落到已 restore 的真实 console，注入还可能串到下一条用例。
    // 上限 5 秒：正常的门禁是毫秒级就落定；超出只说明有用例故意留了长任务，不能把整个套件挂住。
    if (inFlightGates.length > 0) {
      const running = inFlightGates.splice(0);
      await Promise.race([Promise.allSettled(running), sleep(5000)]);
    }
    while (scratch.length > 0) {
      rmSync(scratch.pop()!, { recursive: true, force: true });
    }
    vi.mocked(pushGateFeedback).mockClear();
  });

  // ── 审计 1：编辑记录按会话分开 ──────────────────────────────
  describe("每会话独立累加器", () => {
    it("两个会话各自在回合结束时检查：只检自己的根，配额互不占用", async () => {
      const ctx = makeCtx();
      const rootA = makeProject("a");
      const rootB = makeProject("b");
      applyWith(ctx);
      stopEdits(ctx, "s-a", [fileIn(rootA)]);
      await sleep(20);
      stopEdits(ctx, "s-b", [fileIn(rootB)]);
      await sleep(20);

      assert.equal(ctx.specs.length, 2, "两个会话各跑一次门禁");
      assert.equal(ctx.specs.at(0)?.workdir, rootA, "A 只检 A 的根");
      assert.equal(ctx.specs.at(1)?.workdir, rootB, "B 只检 B 的根");
      assert.equal(ctx.followupCalls.length, 2, "两会话各注入一次（配额独立）");
      assert.match(injectedText(ctx, 0), new RegExp(path.basename(rootA), "u"));
      assert.match(injectedText(ctx, 1), new RegExp(path.basename(rootB), "u"));
      assert.match(injectedText(ctx, 1), /请修复上述问题/u, "两次的结论都来自真的跑完了的门禁");
    });

    it("会话 A 的异步门禁在飞时会话 B 统一处理：B 不拿走 A 的账，A 也不二次吃掉 B 的账", async () => {
      const ctx = makeCtx();
      const rootA = makeProject("fly-a");
      const rootB = makeProject("fly-b");
      ctx.shell.execute = async () => ({
        result: async () => {
          await sleep(40);
          return ctx.result;
        },
      });
      applyWith(ctx);
      stopEdits(ctx, "s-a", [fileIn(rootA)]);
      await sleep(5);
      // A 的门禁还在 await 中，此时 B 结束回合
      stopEdits(ctx, "s-b", [fileIn(rootB)]);
      // 两次门禁各 sleep 40 毫秒；固定的 60 毫秒在慢的 runner（Windows）上只会等回一条。
      await vi.waitFor(
        () => {
          assert.equal(ctx.followupCalls.length, 2);
        },
        { timeout: 1000, interval: 10 },
      );

      assert.deepEqual(
        ctx.specs.map((spec) => spec.workdir),
        [rootA, rootB],
        "每个会话的门禁只覆盖自己的根，顺序和注入互不串台",
      );
      assert.equal(ctx.followupCalls.length, 2);
    });

    it("迟到的门禁注入仍然落在自己的 ctx 上：两个 ctx 先后装载时不许串台", async () => {
      // 这里钉住的性质：followup 的目标 ctx 在 makeAgent 那一刻就定下来，不在调用时读"当前 ctx"。
      // 反例（旧实现读模块级的 active）：A 的门禁还在跑 → 换成 B（active=B）→ A 的 gate 晚到，
      // 注入落进 B。而本文件大量用 assert.equal(followupCalls.length, 0/1/2) 做否证断言，
      // 那种串台既可能漏报也可能误报。
      const ctxA = makeCtx();
      const rootA = makeProject("late-a");
      const read = Promise.withResolvers<undefined>();
      ctxA.shell.execute = async () => ({
        result: async () => {
          await read.promise;
          return ctxA.result;
        },
      });
      applyWith(ctxA);
      stopEdits(ctxA, "s-late-a", [fileIn(rootA)]);
      // 收尾 hook 要等得到它：还在跑的门禁必须被登记，否则 afterEach 删临时根时它还在跑。
      await vi.waitFor(
        () => {
          assert.ok(inFlightGates.length > 0, "还在跑的门禁没有被登记，收尾 hook 就等不到它");
        },
        { timeout: 1000, interval: 10 },
      );
      // A 的门禁卡在 shell 上：此时换成另一个 ctx，模拟下一条用例的 ctx 已经生效。
      const ctxB = makeCtx();
      applyWith(ctxB);
      read.resolve(undefined);
      await vi.waitFor(
        () => {
          assert.equal(ctxA.followupCalls.length, 1);
        },
        { timeout: 1000, interval: 10 },
      );
      assert.equal(ctxB.followupCalls.length, 0, "A 的迟到注入不得落进 B 的 followupCalls");
      assert.equal(ctxB.specs.length, 0, "B 也不该为 A 的根跑门禁");
    });

    it("同一个文件被两个会话编辑：每个会话都过一遍门禁（记录不共享就不会被吞掉）", async () => {
      const ctx = makeCtx();
      const shared = makeProject("shared");
      const file = fileIn(shared);
      applyWith(ctx);
      stopEdits(ctx, "s-1", [file]);
      await sleep(20);
      stopEdits(ctx, "s-2", [file]);
      await sleep(20);
      assert.equal(ctx.specs.length, 2, "两个会话各自为同一个根跑一次门禁");
    });

    it("会话 A 的 drain 中途失败，也不把它的记录混进会话 B 的门禁（共用一个实例就会串台）", async () => {
      // 这里钉住的性质：**一个会话里未复查的编辑，永远不会进入另一个会话的门禁**。
      // 累加器若为全局单例，note/drain 之间任何一次异常（本测试注入）都会把 A 的
      // 待复查的文件留在同一个实例里，被 B 的 drain 整批拿走 → 为 A 的根跑门禁、
      // 修复指令和配额记到 B 名下，而 A 的游标已经前进 → A 永远不再复查（静默丢掉门禁）。
      const ctx = makeCtx();
      const rootA = makeProject("leak-a");
      const rootB = makeProject("leak-b");
      const spy = vi.spyOn(EditAccumulator.prototype, "drain").mockImplementationOnce(() => {
        throw new Error("injected: drain failed mid-turn");
      });
      const log = capture();
      try {
        applyWith(ctx);
        stopEdits(ctx, "s-leak-a", [fileIn(rootA)]);
        await sleep(20);
        assert.equal(ctx.specs.length, 0, "A 的 drain 抛错 → A 这一轮不跑门禁（由外层接住）");
        stopEdits(ctx, "s-leak-b", [fileIn(rootB)]);
        await sleep(20);
      } finally {
        log.restore();
        spy.mockRestore();
      }
      assert.equal(ctx.specs.length, 1, "B 只跑自己那一条门禁");
      assert.equal(ctx.specs.at(0)?.workdir, rootB, "B 绝不为 A 的根跑门禁");
      assert.equal(ctx.followupCalls.length, 1);
      const text = injectedText(ctx);
      assert.match(text, new RegExp(path.basename(rootB), "u"));
      assert.ok(!text.includes(path.basename(rootA)), "注入文案不得夹带另一个会话的根（会话串台）");
    });

    it("两会话的配额彼此独立：B 的失败不消耗 A 的注入次数", async () => {
      const ctx = makeCtx();
      const rootA = makeProject("quota-a");
      const rootB = makeProject("quota-b");
      applyWith(ctx);
      // 真实会话语义：每会话一条持续追加的事件日志（游标按 seq 增量读）
      const logA: unknown[] = [];
      const logB: unknown[] = [];
      const agentA = makeAgent(ctx, "s-a", logA);
      const agentB = makeAgent(ctx, "s-b", logB);
      // A 用满配额（maxInjectsPerTurn=2）
      pushEdit(logA, fileIn(rootA));
      stop(ctx, agentA, 1);
      await sleep(20);
      pushEdit(logA, fileIn(rootA, "b.ts"));
      stop(ctx, agentA, 2);
      await sleep(20);
      const afterA = ctx.followupCalls.length;
      // B 第一次失败仍应拿到修复指令（不共享配额）
      pushEdit(logB, fileIn(rootB));
      stop(ctx, agentB, 1);
      await sleep(20);
      assert.equal(afterA, 2, "A 注入两次后到顶");
      assert.equal(ctx.followupCalls.length, 3, "B 的配额独立");
      assert.match(injectedText(ctx, 2), new RegExp(path.basename(rootB), "u"));
    });
  });

  // ── 审计 2：sandboxPolicy 按会话解析并传入执行 ──────────────
  describe("sandboxPolicy 线程", () => {
    it("shell.resolve 收到按会话解析出的策略（不是部署级回落）", async () => {
      const ctx = makeCtx();
      const root = makeProject("pol");
      ctx.sandboxPolicy = () => ({ mode: SANDBOX_MODE_WORKSPACE_WRITE, workspaceRoot: root });
      applyWith(ctx);
      const agent = stopEdits(ctx, "s-pol", [fileIn(root)]);
      await sleep(20);

      assert.equal(ctx.policyRequests.length, 1, "策略按会话解析一次");
      const [request] = ctx.policyRequests;
      assert.equal(
        (request as { session?: unknown }).session,
        agent.session,
        "resolve({ session }) 必须带真实会话对象（否则忽略会话 sandbox/mode 覆盖）",
      );
      assert.equal(ctx.specs.at(0)?.sandboxPolicy?.mode, SANDBOX_MODE_WORKSPACE_WRITE);
      assert.equal(ctx.specs.at(0)?.sandboxPolicy?.workspaceRoot, root);
      assert.equal(ctx.followupCalls.length, 1, "策略齐备时代禁照常按结果判定");
      assert.match(injectedText(ctx), /请修复上述问题/u, "策略齐备 → 结论是代码失败");
    });

    it("策略服务缺失（不是沙箱的 executor）→ 不传 sandboxPolicy，门禁照常执行", async () => {
      const ctx = makeCtx();
      const root = makeProject("pol-none");
      applyWith(ctx);
      stopEdits(ctx, "s-none", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 1);
      assert.equal(ctx.specs.at(0)?.sandboxPolicy, undefined);
    });

    it("策略 resolve 抛错 → 一门不跑，注入「未执行」（绝不回落到部署级策略）", async () => {
      const ctx = makeCtx();
      const root = makeProject("pol-bad");
      ctx.sandboxPolicy = () => {
        throw new Error("projection store unavailable");
      };
      const log = capture();
      applyWith(ctx);
      try {
        stopEdits(ctx, "s-bad", [fileIn(root)]);
        await sleep(30);
      } finally {
        log.restore();
      }
      assert.equal(ctx.specs.length, 0, "策略未知时不得执行任何门禁命令");
      assert.equal(ctx.followupCalls.length, 1, "必须注入未执行说明，不能静默放过");
      const text = injectedText(ctx);
      assert.match(text, /未能执行/u);
      assert.match(text, /沙箱策略无法解析/u);
      assert.ok(!text.includes("请修复上述问题"), "不得产出假的「修这些错」指令");
      assert.equal(vi.mocked(pushGateFeedback).mock.calls.length, 0, "不得污染记忆环");
      assert.equal(ctx.reports.at(0)?.category, BUS_CATEGORY_NOT_RUN, BUS_NOT_RUN_MESSAGE);
    });
  });

  // ── 审计 3：ShellRunResult.sandbox 三字段 + SandboxUnavailableError ──
  describe("沙箱事实读取", () => {
    it("sandbox.denied → 未执行说明（策略拒绝 ≠ 代码失败），不写记忆", async () => {
      const ctx = makeCtx();
      const root = makeProject("deny");
      ctx.result = {
        exitCode: 1,
        stdout: { text: "bwrap: creating pivot_root failed", truncated: false },
        stderr: { text: "Operation not permitted", truncated: false },
        sandbox: { mode: "read-only", denied: true, enforcement: "full" },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-deny", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.followupCalls.length, 1, "策略拒绝必须让用户知情，不能算通过");
      const text = injectedText(ctx);
      assert.match(text, /沙箱策略拒绝/u);
      assert.match(text, /read-only/u, "文案要带实际沙箱模式");
      assert.ok(!text.includes("请修复上述问题"), "策略拒绝不得复用代码失败模板");
      assert.equal(vi.mocked(pushGateFeedback).mock.calls.length, 0);
      assert.equal(ctx.reports.at(0)?.category, BUS_CATEGORY_NOT_RUN);
    });

    it("sandbox.runnerFailed → 未执行说明（runner 挂了根本没跑）", async () => {
      const ctx = makeCtx();
      const root = makeProject("runner");
      ctx.result = {
        exitCode: 1,
        stdout: { text: "", truncated: false },
        stderr: { text: "acl-runner: token creation failed", truncated: false },
        sandbox: { mode: SANDBOX_MODE_WORKSPACE_WRITE, denied: false, runnerFailed: true },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-run", [fileIn(root)]);
      await sleep(20);
      assert.match(injectedText(ctx), /runner 启动失败/u);
      // 「未执行」路径不得污染记忆与 lesson-loop：这是审计里单独点名的一类回归。
      assert.equal(vi.mocked(pushGateFeedback).mock.calls.length, 0, "runner 失败不写记忆");
      assert.equal(ctx.reports.at(0)?.category, BUS_CATEGORY_NOT_RUN, BUS_NOT_RUN_MESSAGE);
    });

    it("exit 0 + enforcement=partial → 仍算通过，但打 warn（边界不完整要可观测）", async () => {
      const ctx = makeCtx();
      const root = makeProject("partial");
      ctx.result = {
        exitCode: 0,
        stdout: { text: "", truncated: false },
        stderr: { text: "", truncated: false },
        sandbox: { mode: SANDBOX_MODE_WORKSPACE_WRITE, denied: false, enforcement: "partial" },
      };
      const log = capture();
      applyWith(ctx);
      try {
        stopEdits(ctx, "s-part", [fileIn(root)]);
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.equal(ctx.followupCalls.length, 0, "部分生效不是失败，判通过");
      assert.ok(
        log.lines.some((line) => line.includes("PARTIAL")),
        "partial enforcement 必须 warn",
      );
    });

    it("run 抛 SandboxUnavailableError → 未执行说明，不再是 PASS", async () => {
      const ctx = makeCtx();
      const root = makeProject("unavail");
      const error = new Error('sandbox mode "read-only" is requested but no backend is usable');
      // type-escape: 宿主约定抛出的 Error 带 code 字段，Error 类型面上没有它
      (error as unknown as { code: string }).code = "SANDBOX_UNAVAILABLE";
      ctx.shellRunError = error;
      const log = capture();
      applyWith(ctx);
      try {
        stopEdits(ctx, "s-un", [fileIn(root)]);
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.equal(ctx.followupCalls.length, 1, "沙箱不可用不得算通过（旧实现报 PASS）");
      assert.match(injectedText(ctx), /沙箱在本机不可用/u);
      assert.ok(
        log.lines.some((line) => line.includes("gate did not run")),
        "抛错要落 error 日志",
      );
      assert.equal(vi.mocked(pushGateFeedback).mock.calls.length, 0, "沙箱不可用不写记忆");
      assert.equal(ctx.reports.at(0)?.category, BUS_CATEGORY_NOT_RUN, BUS_NOT_RUN_MESSAGE);
    });

    it("run 抛普通错（准备期失败：workdir 不存在/spawn 失败）→ 未执行说明", async () => {
      const ctx = makeCtx();
      const root = makeProject("spawn");
      ctx.shellRunError = new Error("spawn pnpm ENOENT");
      const log = capture();
      applyWith(ctx);
      try {
        stopEdits(ctx, "s-spawn", [fileIn(root)]);
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.equal(ctx.followupCalls.length, 1, "准备阶段失败时不能静默放过");
      assert.match(injectedText(ctx), /门禁未能启动（spawn pnpm ENOENT）/u);
      assert.equal(ctx.reports.at(0)?.category, BUS_CATEGORY_NOT_RUN);
    });

    it("run 抛非 Error（字符串 / 对象）→ 摘要仍可读且判未执行", async () => {
      const ctx = makeCtx();
      const root = makeProject("throwstring");
      // 故意抛非 Error（类型上伪装）：宿主侧的兜底处理必须给出可读的摘要，而不是 [object Object]
      // type-escape: 宿主可能抛非 Error（字符串），要钉住兜底摘要仍可读且判未执行
      ctx.shellRunError = "boom-not-an-error" as unknown as Error;
      const log = capture();
      applyWith(ctx);
      try {
        stopEdits(ctx, "s-str", [fileIn(root)]);
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.match(injectedText(ctx), /boom-not-an-error/u);

      const odd = makeCtx();
      // type-escape: 刻意抛对象形状的异常，验证摘要打印 unknown error 而不是 [object Object]
      odd.shellRunError = { weird: true } as unknown as Error;
      applyWith(odd);
      stopEdits(odd, "s-obj", [fileIn(root)]);
      await sleep(20);
      assert.match(injectedText(odd), /门禁未能启动（unknown error）/u, "非 Error 抛出也有摘要");
    });
  });

  // ── 审计 4：CollectedOutput 截断（内存里保留的是尾部）───────
  describe("截断证据", () => {
    it("truncated + 可读 spillPath → 标注截断并补回头部摘录", async () => {
      const ctx = makeCtx();
      const root = makeProject("spill");
      const spill = path.join(root, "stdout-spill.log");
      writeFileSync(spill, "error TS1005: THE ROOT CAUSE IS THE FIRST LINE\nrest of output\n");
      ctx.result = {
        exitCode: 1,
        stdout: { text: "error TS9999: tail noise", truncated: true, spillPath: spill },
        stderr: { text: "", truncated: false },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-spill", [fileIn(root)]);
      await sleep(20);
      const text = injectedText(ctx);
      assert.match(text, /证据截断/u, "必须标注证据被截断");
      assert.match(text, /THE ROOT CAUSE IS THE FIRST LINE/u, "头部根因要从 spill 里读回来");
      assert.match(text, /tail noise/u, "尾部原文保留");
    });

    it("truncated 无 spillPath → 标注「无写到磁盘文件」，只送尾部", async () => {
      const ctx = makeCtx();
      const root = makeProject("spill2");
      ctx.result = {
        exitCode: 1,
        stdout: { text: "tail only", truncated: true },
        stderr: { text: "", truncated: false },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-spill2", [fileIn(root)]);
      await sleep(20);
      const text = injectedText(ctx);
      assert.match(text, /无落盘文件/u);
      assert.match(text, /tail only/u);
      assert.ok(!text.includes("头部摘录"), "读不到头部时不伪造摘录");
    });

    it("spillPath 不可读 → 只标注截断", async () => {
      const ctx = makeCtx();
      const root = makeProject("spill3");
      ctx.result = {
        exitCode: 1,
        stdout: {
          text: "tail",
          truncated: true,
          spillPath: fileIn(root, "gone.log"),
        },
        stderr: { text: "", truncated: false },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-spill3", [fileIn(root)]);
      await sleep(20);
      assert.match(injectedText(ctx), /证据截断/u);
      assert.ok(!injectedText(ctx).includes("头部摘录"), "读不到就不伪造头部");
    });

    it("spillPath 非绝对路径 → 不去读（防越界读任意文件）", async () => {
      const ctx = makeCtx();
      const root = makeProject("spill4");
      ctx.result = {
        exitCode: 1,
        stdout: { text: "tail", truncated: true, spillPath: "relative/spill.log" },
        stderr: { text: "", truncated: false },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-spill4", [fileIn(root)]);
      await sleep(20);
      assert.match(injectedText(ctx), /证据截断/u);
      assert.ok(!injectedText(ctx).includes("头部摘录"));
    });
  });

  // ── 装载边界：检查 ctx 上的服务是否齐备（不写断言、也不留例外注释，判不齐就不装载）──
  describe("装载前检查 ctx 上的服务是否齐备", () => {
    /** 逐成员缺一例：守卫的每个 && 分支都要真的走到（fail-closed 不能只测第一道）。
     *  顺序与 isGateHost 的短路序一致（get→on→effect→inject→fiber→describe→configure）。 */
    const broken: { label: string; ctx: unknown }[] = [
      { label: "非对象 ctx", ctx: undefined },
      { label: "缺 get", ctx: { ...armedCtx(), get: undefined } },
      { label: "缺 on", ctx: { ...armedCtx(), on: "not-a-function" } },
      { label: "缺 effect", ctx: { ...armedCtx(), effect: undefined } },
      { label: "缺 inject", ctx: { ...armedCtx(), inject: undefined } },
      { label: "缺 fiber", ctx: { ...armedCtx(), fiber: undefined } },
      { label: "settings.describe 非函数", ctx: { ...armedCtx(), settings: {} } },
      {
        label: "settings.configure 非函数",
        ctx: { ...armedCtx(), settings: { describe: () => [] } },
      },
    ];

    // 表驱动：每一行的 label 进标题（`$label`），所以八档缺件的用例各自有名可寻。
    it.each(broken)("$label → 不调用任何 ctx 成员、只记一条 error", (item) => {
      guardCalls.length = 0;
      const log = capture();
      try {
        // 用真实 schema 默认而不是空对象：refsOf 会先做键集对齐，空对象在守卫之前就会抛。
        // 这几行验的是「服务不齐备 → 不碰 ctx」，配置值取什么都不影响这条判断。
        applyGate(item.ctx, schemaDefaults());
      } finally {
        log.restore();
      }
      assert.ok(
        log.lines.some((line) => line.includes("gate not armed")),
        "必须显式说明未装载",
      );
      assert.deepEqual(guardCalls, [], "服务不齐备时不得调用 ctx 的任何成员");
      assert.ok(
        !log.lines.some((line) => line.includes("Cannot read")),
        "不得靠抛错来失败（异常会被宿主转成一条 turn kind:error）",
      );
    });

    it("服务齐备 → 正常注册监听（不要把正常的 ctx 误拦下来）", () => {
      guardCalls.length = 0;
      const ctx = armedCtx();
      applyGate(ctx, schemaDefaults());
      assert.deepEqual(
        guardCalls,
        ["get", "inject", "effect", "configure", "inject", "on", "effect"],
        "装载只走 get（单实例锁读锁名）→inject→(子上下文)effect→configure、on 注册监听、" +
          "effect 挂卸载封口；既不注入也不跑门禁（describe 只在回合里读语言时才走到）",
      );
    });

    it("0.1.7 的宿主没有 settings.register → 缺它照样装载（这里不得退回旧的判断条件）", () => {
      // 这条断言钉住的是一个 P0 级回归：register 被宿主移除后，把它当成硬性前提会让每台真宿主
      // 都判成"服务不齐备"，`gate not armed` 成为唯一的失败形态，而且没有任何设置入口。
      guardCalls.length = 0;
      const ctx = armedCtx();
      applyGate(ctx, schemaDefaults());
      assert.ok(
        !guardCalls.includes("register"),
        "装载路径不得再调 settings.register（它已不存在）",
      );
      assert.ok(guardCalls.includes("configure"), "改走 configure 登记页面策略");
    });

    it("同一作用域第二次装配让路：不重复注册、不抛错（market 热挂 + bundle 层双路径）", () => {
      // 双路径：market 的热挂子树与本包的 bundle 层解析到同一份模块，却各起一个 fiber、
      // 各跑一次 apply。本包的注册面（事件监听、两处 svc.inject 挂的投影与设置页策略）都既不
      // 去重也不抛错，第二份会静默各挂一份——门禁判定与台账写入都会跑两遍。
      const ctx = makeCtx();
      applyWith(ctx);
      const providedAfterFirst = { ...ctx.provided };
      const effectsAfterFirst = ctx.effects.length;
      const handlersAfterFirst = Object.keys(ctx.handlers).toSorted();
      let printed: string[];
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      try {
        assert.doesNotThrow(() => {
          applyWith(ctx);
        });
      } finally {
        // `mockRestore()` 连调用记录一起清掉，所以必须在它之前把实参抄出来。
        printed = warnings.mock.calls.map(([line]) => String(line));
        warnings.mockRestore();
      }
      assert.deepEqual(ctx.provided, providedAfterFirst, "第二份不该再注册任何服务");
      assert.equal(ctx.effects.length, effectsAfterFirst, "第二份不该再挂任何 effect");
      assert.deepEqual(
        Object.keys(ctx.handlers).toSorted(),
        handlersAfterFirst,
        "第二份不该再登记监听",
      );
      assert.equal(printed.length, 1, "让路时大声说明一次");
      assert.match(printed[0] ?? "", /检测到本插件已在同一作用域内装载/u);
    });

    it("服务齐备时门禁照常工作（这条回归断言固定的是：不要把真实的 ctx 拦掉）", async () => {
      const ctx = makeCtx();
      const root = makeProject("guard-ok");
      applyWith(ctx);
      stopEdits(ctx, "s-guard", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "齐备 ctx 未被守卫误拦");
    });
  });

  // ── 审计 6/8：载荷与卸载边界 ───────────────────────────────
  describe("载荷与卸载边界", () => {
    it("agent 缺失 → 直接返回（不记录、不跑门禁、不抛错）", async () => {
      const ctx = makeCtx();
      applyWith(ctx);
      ctx.handlers["agent/turn-stopping"]!({ turn: 1 });
      await sleep(20);
      assert.equal(ctx.specs.length, 0);
      assert.equal(ctx.followupCalls.length, 0);
    });

    it("handler 内部抛错 → 由外层接住并记日志，不把这一回合弄崩", async () => {
      const ctx = makeCtx();
      applyWith(ctx);
      const log = capture();
      try {
        // session 缺失（异常的载荷）→ 读 header 抛 TypeError → 被外层接住
        ctx.handlers["agent/turn-stopping"]!({ agent: { status: "running" }, turn: 1 });
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.ok(
        log.lines.some((line) => line.includes("turn-stopping handler failed")),
        "外层接住时的日志必须出现",
      );
      assert.equal(ctx.specs.length, 0);
    });

    it("sessionQuery 未装配（官方的观察接口不在）→门禁不跑、不误报，并且点名一次", async () => {
      const ctx = makeCtx();
      const root = makeProject("noreader");
      // 迁移前这一档是「session 上没有同步事件读取」；记录改走官方 ctx.sessionQuery 之后，
      // 同一档降级的新形态就是该服务未装配（精简 profile / 尚未 provide）。
      Reflect.deleteProperty(ctx, "sessionQuery");
      applyWith(ctx);
      const agent = {
        session: { id: "s-nr", header: { cwd: root } },
        status: "running",
        inbox: { nextTurn: [], nextStep: [] },
        followup: () => {
          assert.fail("无事件窗时不得注入");
        },
      };
      const log = capture();
      try {
        stop(ctx, agent, 1);
        await sleep(20);
        // 第二趟仍然缺席：warn 只发一次（不每个回合刷一屏），门禁仍然不跑
        stop(ctx, agent, 2);
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.equal(ctx.specs.length, 0);
      assert.equal(ctx.followupCalls.length, 0);
      assert.equal(
        log.lines.filter((line) => line.includes("sessionQuery service unavailable")).length,
        1,
        "整套门禁都不生效时必须点名一次——静默的『一直不跑』和『一直没问题』读起来是一样的",
      );
    });

    it("observeSession 拒绝（会话已卸载/存储读不出）→ 游标不推进、不误报、点名一次", async () => {
      const ctx = makeCtx();
      const root = makeProject("rejects");
      applyWith(ctx);
      const log: unknown[] = [editEvent(fileIn(root))];
      const agent = makeAgent(ctx, "s-rej", log, { cwd: root });
      const working = ctx.sessionQuery;
      ctx.sessionQuery = {
        observeSession: async (): Promise<never> => {
          throw new Error("session log unreadable");
        },
      };
      const captured = capture();
      try {
        stop(ctx, agent, 1);
        await sleep(20);
        // 第二趟仍然拒绝：读取失败也只点名一次
        stop(ctx, agent, 2);
        await sleep(20);
      } finally {
        captured.restore();
      }
      assert.equal(ctx.specs.length, 0, "观察接口抛错：既不跑门禁，也不误报通过");
      assert.equal(ctx.followupCalls.length, 0);
      assert.equal(
        captured.lines.filter((line) => line.includes("session event read returned no window"))
          .length,
        1,
        "读失败要可观测，但只说一次",
      );
      // 游标必须没被这次失败污染：读取恢复正常后，同一批编辑照样查得到（不会静默丢掉门禁）。
      // exactOptionalPropertyTypes：替身字段是可选的，恢复只在拿得到时写回。
      if (working !== undefined) {
        ctx.sessionQuery = working;
      }
      stop(ctx, agent, 3);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "游标未被污染 → 下一趟照样查到");
      assert.equal(ctx.followupCalls.length, 1);
    });

    it("取事件时只要 events：observeSession 必须显式关掉投影计算", async () => {
      const ctx = makeCtx();
      const root = makeProject("proj-none");
      applyWith(ctx);
      const seen: unknown[][] = [];
      ctx.sessionQuery = {
        observeSession: async (...args: unknown[]) => {
          seen.push(args);
          return observationOfFiredSession();
        },
      };
      stopEdits(ctx, "s-pn", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "关掉投影不影响事件的读取和门禁");
      // 官方默认 projectionMode: "all" 会让宿主为整份日志算全部投影，而本包只读 events。
      assert.deepEqual(seen[0]?.[1], { projectionMode: "none" });
    });

    it("每份拿到的观察句柄恰好释放一次；读取被拒绝时不调用释放函数", async () => {
      const ctx = makeCtx();
      const root = makeProject("lease");
      applyWith(ctx);
      // 计数独立于被测代码：上游 prepared lease 靠 `[Symbol.dispose]` 归还缓存 pin，
      // 冷读一次不释放就永久占住一条缓存，容量驱逐永远跳过它。
      let leased = 0;
      let released = 0;
      const leasedObservation = (): {
        data: { readEvents: () => Promise<unknown> };
        inheritedEventCount: number | undefined;
        [Symbol.dispose]: () => void;
      } => {
        leased += 1;
        return { ...observationOfFiredSession(), [Symbol.dispose]: () => void (released += 1) };
      };
      ctx.sessionQuery = { observeSession: async () => leasedObservation() };
      stopEdits(ctx, "s-lease", [fileIn(root)]);
      await sleep(20);
      assert.equal(leased, 1);
      assert.equal(released, 1, "成功读到窗口的那一份必须释放");
      // 再来一趟回合结束：每趟各自释放自己那一份，而不是"整个生命周期只释放一次"。
      stopEdits(ctx, "s-lease", [fileIn(root)], {}, 2);
      await sleep(20);
      assert.equal(leased, 2);
      assert.equal(released, 2);

      // 非数组交付：窗口没算出来，观察接口照样已经取得，仍要释放。
      const nonArray = makeCtx();
      const nonArrayRoot = makeProject("lease-badarr");
      applyWith(nonArray);
      let badLeased = 0;
      let badReleased = 0;
      nonArray.sessionQuery = {
        observeSession: async () => {
          badLeased += 1;
          return {
            data: { readEvents: async () => ({ not: "an array" }) },
            inheritedEventCount: undefined,
            [Symbol.dispose]: () => void (badReleased += 1),
          };
        },
      };
      stopEdits(nonArray, "s-lease-bad", [fileIn(nonArrayRoot)]);
      await sleep(20);
      assert.equal(badLeased, 1);
      assert.equal(badReleased, 1, "降级路径也要释放：那一份 lease 一样 pin 着缓存");
      assert.equal(nonArray.specs.length, 0);

      // 读取这一步自己拒绝：没有观察句柄可释放，不得去调用不存在的释放函数。
      const rejecting = makeCtx();
      applyWith(rejecting);
      const captured = capture();
      try {
        rejecting.sessionQuery = {
          observeSession: async (): Promise<never> => {
            throw new Error("session log unreadable");
          },
        };
        stopEdits(rejecting, "s-lease-rej", [fileIn(makeProject("lease-rej"))]);
        await sleep(20);
      } finally {
        captured.restore();
      }
      assert.equal(rejecting.specs.length, 0, "被拒绝 ⇒ 不推进游标、不开门禁");
    });

    it("观察读取返回非数组 → 游标不推进、不误报通过", async () => {
      const ctx = makeCtx();
      const root = makeProject("badarr");
      applyWith(ctx);
      const log: unknown[] = [editEvent(fileIn(root))];
      const agent = makeAgent(ctx, "s-badarr", log, { cwd: root });
      // type-escape: 生产侧只读观察接口；测试替换夹具事件读取伪造非数组返回以触达防御分支
      const session = agent.session as unknown as { fixtureEvents: (from?: number) => unknown };
      session.fixtureEvents = () => ({ not: "an array" });
      stop(ctx, agent, 1);
      await sleep(20);
      assert.equal(ctx.specs.length, 0, "非数组事件窗：读不出编辑，不误跑也不误报");
      assert.equal(ctx.followupCalls.length, 0);
      // 游标必须没被非数组结果污染：恢复正常读法后，同一批编辑照样被查到
      session.fixtureEvents = (from?: number) => log.slice(from ?? 0);
      stop(ctx, agent, 2);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "游标没被污染 → 不会静默丢掉门禁");
      assert.equal(ctx.followupCalls.length, 1, "结论是代码失败（exit 1），不是通过");
      assert.match(injectedText(ctx), /请修复上述问题/u);
    });

    it("插件卸载时的收尾：abort 还在跑的门禁+ await 等它落定 + 迟到的结果就地丢弃（既不注入也不写总线）", async () => {
      const ctx = makeCtx();
      const root = makeProject("dispose");
      const secondRoot = makeProject("dispose-second");
      // 可控的门禁：结果释放之前一直在跑（deferred，用 Promise.withResolvers，不用 new Promise）
      const gate = Promise.withResolvers<unknown>();
      ctx.shell.execute = async () => ({
        // 结果释放前一直在飞；await 版与旧的 `gate.promise.then(...)` 逐位同形：
        // 只有在 result() 被调用时才开始等 gate，gate 若拒绝仍从 result() 抛出。
        result: async () => {
          await gate.promise;
          return ctx.result;
        },
      });
      applyWith(ctx);
      // 两个根：卸载发生在第一门在飞时，第二门不得起飞（批次在每门前复判卸载信号）。
      stopEdits(ctx, "s-disp", [fileIn(root), fileIn(secondRoot)]);
      await sleep(5);
      assert.equal(ctx.specs.length, 1, "门禁已经开跑");
      // 卸载：disposer 交回 Promise——cordis 卸载会 await 它（installed fiber.d.ts
      // "they may be async, in which case unloading awaits them"）。
      const disposer = ctx.effects.at(-1)!;
      const unload = disposer() as Promise<void>;
      assert.equal(
        await settledWithin(unload),
        false,
        "还在跑的门禁落定之前，卸载不得完成（defensive-patterns.md 里 quiescence 那一段）",
      );
      assert.equal(
        ctx.specs.at(0)?.signal?.aborted,
        true,
        "disposer 必须 abort 还在跑的门禁的执行信号（旧实现只置 disposed 标记，进程活得比卸载久）",
      );
      // 被中止的执行迟到返回（mock 不真杀进程，等价 abort 后的结果到位）
      gate.resolve(undefined);
      await unload;
      assert.equal(await settledWithin(unload), true, "门禁落定之后卸载完成");
      assert.equal(ctx.followupCalls.length, 0, "卸载后不得再向会话注入");
      assert.equal(ctx.specs.length, 1, "卸载后第二门不得起飞（每门前复判卸载信号）");
      assert.equal(
        ctx.reports.length,
        0,
        "被中止的门禁的结果就地丢弃：既不算代码失败的事实，也不是'请手动跑'的素材，不写进 lesson-loop",
      );
    });

    it("卸载正好落在读取记录的那段时间里时，这批检查起步之前就收尾，一条都不开", async () => {
      const ctx = makeCtx();
      const root = makeProject("dispose-read");
      const read = Promise.withResolvers<{
        data: { readEvents: () => Promise<unknown[]> };
        inheritedEventCount: number | undefined;
        [Symbol.dispose]: () => void;
      }>();
      ctx.sessionQuery = {
        observeSession: () => read.promise,
      };
      applyWith(ctx);
      stopEdits(ctx, "s-disp-read", [fileIn(root)]);
      await sleep(5);
      const disposer = ctx.effects.at(-1)!;
      const unload = disposer() as Promise<void>;
      await sleep(5);
      read.resolve({
        data: { readEvents: async () => [editEvent(fileIn(root))] },
        inheritedEventCount: undefined,
        [Symbol.dispose]: noopDispose,
      });
      await unload;
      await sleep(20);
      assert.equal(ctx.specs.length, 0, "abort 之后这一批起步就收尾：不开任何门禁");
      assert.equal(ctx.followupCalls.length, 0, "也不注入");
    });

    it("卸载之后新到的回合结束整趟放弃（不读记录、不开门禁、不注入）", async () => {
      const ctx = makeCtx();
      const root = makeProject("dispose-new");
      applyWith(ctx);
      // 像 cordis 卸载那样把所有 disposer 的返回值都等掉：只看同步段会漏掉
      // 「旗标在 await 之后才置位」这类回归。
      await Promise.all(ctx.effects.map(async (cleanup) => cleanup()));
      stopEdits(ctx, "s-disp-new", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 0, "卸载之后的回合结束不再起步");
      assert.equal(ctx.followupCalls.length, 0, "更不会注入");
    });

    it("卸载落在列出队友之后 → 不再排空累加器、不开门禁", async () => {
      const ctx = makeCtx();
      const root = makeProject("dispose-list");
      applyWith(ctx);
      let unload: Promise<void> | undefined;
      ctx.provided["subagents"] = {
        listDescendants: async () => {
          // 列目录期间卸载：这是串行段里**最后一个** await 点。
          unload = ctx.effects.at(-1)!() as Promise<void>;
          await unload;
          return [];
        },
      };
      stopEdits(ctx, "s-disp-list", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 0, "卸载后不排空、不开门禁");
      assert.equal(ctx.followupCalls.length, 0);
    });

    it("卸载落在冷读队友台账期间 → 后台批次在 drain 之前就收尾", async () => {
      const ctx = makeCtx();
      const root = makeProject("dispose-merge");
      const cold = Promise.withResolvers<{
        data: { readEvents: () => Promise<unknown[]> };
        inheritedEventCount: number | undefined;
        [Symbol.dispose]: () => void;
      }>();
      applyWith(ctx);
      const original = ctx.sessionQuery!;
      ctx.provided["subagents"] = {
        listDescendants: async () => [{ kind: "child", id: "s-child", path: "reviewer" }],
      };
      ctx.provided["agents"] = { list: () => [{ id: "s-child", status: "idle" }] };
      ctx.sessionQuery = {
        observeSession: (id: string) =>
          id === "s-child" ? cold.promise : original.observeSession(id),
      };
      stopEdits(ctx, "s-disp-merge", [fileIn(root)]);
      await sleep(10);
      const unload = ctx.effects.at(-1)!() as Promise<void>;
      await sleep(5);
      cold.resolve({
        data: { readEvents: async () => [] },
        inheritedEventCount: undefined,
        [Symbol.dispose]: noopDispose,
      });
      await unload;
      await sleep(20);
      assert.equal(ctx.specs.length, 0, "卸载后后台批次不得再发门禁");
    });

    it("这一批门禁自己出故障时由顶层 catch 记 error，不产生 unhandledRejection", async () => {
      const ctx = makeCtx();
      const root = makeProject("batch-fail");
      const gate = Promise.withResolvers<unknown>();
      ctx.shell.execute = async () => ({
        // 结果释放前一直在飞；await 版与旧的 `gate.promise.then(...)` 逐位同形：
        // 只有在 result() 被调用时才开始等 gate，gate 若拒绝仍从 result() 抛出。
        result: async () => {
          await gate.promise;
          return ctx.result;
        },
      });
      applyWith(ctx);
      const agent = makeAgent(ctx, "s-batch", [editEvent(fileIn(root))]);
      // 门禁还在跑的时候把 inbox 换成会抛错的 getter：处理结果时 preInjectCheck 读它就炸——
      // 旧实现这一层没有 catch，rejection 直奔 unhandledRejection。
      const log = capture();
      try {
        stop(ctx, agent, 1);
        await sleep(5);
        Object.defineProperty(agent, "inbox", {
          get() {
            throw new Error("hostile inbox (mock)");
          },
        });
        // 门禁返回 → 处理结果 → 二次校验读 inbox → 抛错 → 这一批由外层接住
        gate.resolve(undefined);
        await sleep(40);
      } finally {
        log.restore();
      }
      assert.ok(
        log.lines.some((line) => line.includes("gate batch failed")),
        "批次故障必须落一条 error（宿主面突变只记日志，不外溢）",
      );
      assert.equal(ctx.followupCalls.length, 0, "故障发生在注入前，不得注入");
    });

    it("turn signal 已取消 → 不注入（数据信号优先）", async () => {
      const ctx = makeCtx();
      const root = makeProject("cancelled");
      const ctrl = new AbortController();
      ctrl.abort();
      const log = capture();
      applyWith(ctx);
      try {
        const cancelAgent = makeAgent(ctx, "s-cancel", [editEvent(fileIn(root))]);
        stop(ctx, cancelAgent, 1, ctrl.signal);
        await sleep(30);
      } finally {
        log.restore();
      }
      assert.equal(ctx.followupCalls.length, 0);
      assert.ok(log.lines.some((line) => line.includes("injection skipped (turn aborted)")));
    });
  });

  // ── 审计 7：ruff.toml 根 ───────────────────────────────────
  it("只有 ruff.toml 的 Python 工程也拿到根和 ruff 这条门禁", async () => {
    const ctx = makeCtx();
    const root = makeRuffProject("py");
    ctx.result = {
      exitCode: 1,
      stdout: { text: "F401 unused import", truncated: false },
      stderr: { text: "", truncated: false },
    };
    applyWith(ctx);
    stopEdits(ctx, "s-py", [fileIn(root, "a.py")]);
    await sleep(20);
    assert.equal(ctx.specs.at(0)?.command, RUFF_CHECK_CMD);
    assert.equal(ctx.specs.at(0)?.workdir, root);
  });

  // pyproject.toml 只是 Python 元数据文件，不是 ruff 的配置标记：只有它在场时发
  // `ruff check .`，会把从未声明用 ruff 的工程按 ruff 默认规则判一遍——这正是本包
  // 要压住的假失败注入（与 pnpm check 只在声明了 check 脚本时才发同一方向）。
  it("pyproject.toml 里没有 ruff 段 → 不给 ruff 这条门禁（只登记信息，不猜）", async () => {
    const ctx = makeCtx();
    const root = makePyprojectProject("norr", '[project]\nname = "t"\n');
    applyWith(ctx);
    stopEdits(ctx, "s-norr", [fileIn(root, "a.py")]);
    await sleep(20);
    assert.deepEqual(ctx.specs, [], "没有 ruff 声明就不该产生任何门禁命令");
    assert.equal(ctx.followupCalls.length, 0, "更不该注入修复指令");
  });

  it("pyproject.toml 里有 [tool.ruff] 段 → 给出 ruff 这条门禁", async () => {
    const ctx = makeCtx();
    const root = makePyprojectProject(
      "withrr",
      '[project]\nname = "t"\n\n[tool.ruff]\nline-length = 100\n',
    );
    ctx.result = {
      exitCode: 1,
      stdout: { text: "F401 unused import", truncated: false },
      stderr: { text: "", truncated: false },
    };
    applyWith(ctx);
    stopEdits(ctx, "s-withrr", [fileIn(root, "a.py")]);
    await sleep(20);
    assert.equal(ctx.specs.at(0)?.command, RUFF_CHECK_CMD);
    assert.equal(ctx.specs.at(0)?.workdir, root);
  });

  it("pyproject.toml 只写了 [tool.ruff.lint] 子表 → 同样认（不要求父表在场）", async () => {
    const ctx = makeCtx();
    const root = makePyprojectProject(
      "subrr",
      '[project]\nname = "t"\n\n[tool.ruff.lint]\nselect = ["E"]\n',
    );
    ctx.result = {
      exitCode: 1,
      stdout: { text: "E501 line too long", truncated: false },
      stderr: { text: "", truncated: false },
    };
    applyWith(ctx);
    stopEdits(ctx, "s-subrr", [fileIn(root, "a.py")]);
    await sleep(20);
    assert.equal(ctx.specs.at(0)?.command, RUFF_CHECK_CMD);
  });

  // 同名目录也是"清单在场"（existsSync 为真），但读不成字符串：此时按"没有信息"处理，
  // 和读不到是同一个方向——不拿一个没读出来的文件去猜该不该给 ruff 这条门禁。
  it("pyproject.toml 读不出来（同名的目录）→ 登记信息缺失，不给 ruff 这条门禁", async () => {
    const ctx = makeCtx();
    const root = path.join(
      tmpdir(),
      `qg-pyproj-dir-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(path.join(root, "pyproject.toml"), { recursive: true });
    writeFileSync(path.join(root, "a.py"), "x = 1\n");
    scratch.push(root);
    applyWith(ctx);
    stopEdits(ctx, "s-dirpy", [fileIn(root, "a.py")]);
    await sleep(20);
    assert.deepEqual(ctx.specs, [], "读不出 ruff 声明时不给门禁");
    assert.equal(ctx.followupCalls.length, 0);
  });

  // ── 会话预算淘汰边界（pruneToSessionBudget）─────────────────
  describe("会话级 Map 预算", () => {
    it("超过 50 个会话后淘汰最旧的：被淘汰的会话重放历史、不会漏掉门禁", async () => {
      const ctx = makeCtx();
      ctx.result = {
        exitCode: 0,
        stdout: { text: "", truncated: false },
        stderr: { text: "", truncated: false },
      };
      applyWith(ctx);
      const root = makeProject("budget");
      const first = [editEvent(fileIn(root))];
      stop(ctx, makeAgent(ctx, "s-first", first), 1);
      await sleep(5);
      const others: unknown[] = [editEvent(fileIn(root))];
      for (let idx = 0; idx < SESSION_COUNT; idx += 1) {
        stop(ctx, makeAgent(ctx, `s-other-${idx}`, others), 1);
      }
      await sleep(300);
      // 先等所有会话的门禁都落定再取基线：还挂在路上的迟到门禁会让下面那条增量断言漏报。
      await vi.waitFor(
        () => {
          assert.equal(ctx.specs.length, 1 + SESSION_COUNT);
        },
        { timeout: 5000 },
      );
      const before = ctx.specs.length;
      // s-first 的游标已经被淘汰 → 下一次回合结束时从 forkCut 重放，本会话历史的编辑被重新检查
      stop(ctx, makeAgent(ctx, "s-first", first), 2);
      await vi.waitFor(
        () => {
          assert.equal(ctx.specs.length, before + 1);
        },
        { timeout: 2000 },
      );
      assert.equal(ctx.specs.at(-1)?.workdir, root, "重放出来的门禁落在被淘汰那个会话自己的项目根");
    });

    it("inbox 忙时的配额剪枝：该会话从未失败过 → 无条目可剪，直接返回", async () => {
      const ctx = makeCtx();
      const root = makeProject("prune-idle");
      applyWith(ctx);
      const agent = makeAgent(ctx, "s-never-failed", [editEvent(fileIn(root))]);
      // type-escape: inbox 是宿主内部队列，公开类型没有它；塞满队列才能触发配额剪枝的早退分支
      (agent as unknown as { inbox: { nextTurn: unknown[] } }).inbox = {
        nextTurn: [{ id: "queued" }],
      };
      stop(ctx, agent, 1);
      await sleep(20);
      assert.equal(ctx.specs.length, 0, "inbox 忙时不跑门禁");
      assert.equal(ctx.followupCalls.length, 0);
    });
  });

  // ── 深仓无根可观测（hitDepthLimit）──────────────────────────
  it("往上超过 10 层都没有清单的文件：warn 会说明这个文件的门禁被跳过了", async () => {
    const ctx = makeCtx();
    applyWith(ctx);
    const deep = `qg-deep-${Date.now()}`;
    const nested = path.join(tmpdir(), deep, ...Array.from({ length: 9 }, (_v, idx) => `d${idx}`));
    const log = capture();
    try {
      stopEdits(ctx, "s-deep", [path.join(nested, "x.ts")]);
      await sleep(20);
    } finally {
      log.restore();
      rmSync(path.join(tmpdir(), deep), { recursive: true, force: true });
    }
    assert.ok(
      log.lines.some((line) => line.includes("no manifest within 10 levels")),
      "深仓跳过必须可观测",
    );
    assert.equal(ctx.specs.length, 0);
  });

  // ── 跨命名空间读取异常：不得把回合弄崩，也不得静默当成"没有编辑要检查" ──
  it("settings.describe() 抛错 → 由外层接住并记录，回合不受影响", async () => {
    // 0.1.7 里插件侧唯一会失败的宿主调用就是 describe()（取语言）：设置值本身是 cordis
    // 解析好的引用，读一份已冻结的快照不存在"读不到"这条路径（旧 scope.get() 那个入口
    // 已随 register 一起消失）。
    const ctx = makeCtx();
    ctx.describeError = new Error("settings provider down");
    const log = capture();
    applyWith(ctx);
    try {
      stopEdits(ctx, "s-cfg", [fileIn(makeProject("cfg"))]);
      await sleep(20);
    } finally {
      log.restore();
    }
    assert.ok(log.lines.some((line) => line.includes("handler failed")));
    assert.equal(ctx.followupCalls.length, 0, "取语言失败时不注入（回合由宿主照常收尾）");
  });

  // ── 剩余分支：形状与边界（覆盖率 100% 的硬条件）─────────────
  describe("边界形状", () => {
    it("inbox 的两个待办队列都没给出 → 视为没有待处理的事，门禁照常执行", async () => {
      const ctx = makeCtx();
      const root = makeProject("emptyinbox");
      applyWith(ctx);
      const agent = makeAgent(ctx, "s-empty-inbox", [editEvent(fileIn(root))]);
      // type-escape: inbox 空对象表示两个待办队列都没给出，公开类型要求这两个字段必填
      (agent as unknown as { inbox: Record<string, unknown> }).inbox = {};
      stop(ctx, agent, 1);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "队列缺省 = 零长度，不得当成'有待处理'");
    });

    it("门禁跑完之后 inbox 才被占用 → 注入前的二次校验会拦下（不抢话）", async () => {
      const ctx = makeCtx();
      const root = makeProject("racetobusy");
      ctx.shell.execute = async () => ({
        result: async () => {
          await sleep(40);
          return ctx.result;
        },
      });
      const log = capture();
      applyWith(ctx);
      let agent: ReturnType<typeof makeAgent> | undefined;
      try {
        agent = stopEdits(ctx, "s-race", [fileIn(root)]);
        await sleep(5);
        // type-escape: inbox 在门禁跑完之后才被占用，要钉住注入前的二次校验；该字段不在公开类型里
        (agent as unknown as { inbox: { nextTurn: unknown[] } }).inbox = {
          nextTurn: [{ id: "queued" }],
        };
        await sleep(60);
      } finally {
        log.restore();
      }
      assert.equal(ctx.followupCalls.length, 0, "用户已排队 → 不注入");
      assert.ok(
        log.lines.some((line) => line.includes("injection skipped (inbox busy)")),
        "拦截原因要进日志（H4）",
      );
    });

    it("exit 126（门禁命令不可执行）→ 未执行的说明", async () => {
      const ctx = makeCtx();
      const root = makeProject("e126");
      ctx.result = {
        exitCode: 126,
        stdout: { text: "", truncated: false },
        stderr: { text: "sh: /usr/local/bin/tsc: Permission denied", truncated: false },
      };
      const log = capture();
      applyWith(ctx);
      try {
        stopEdits(ctx, "s-126", [fileIn(root)]);
        await sleep(20);
      } finally {
        log.restore();
      }
      assert.match(injectedText(ctx), /命令不可执行/u);
      assert.ok(log.lines.some((line) => line.includes("gate tool unavailable")));
      assert.equal(vi.mocked(pushGateFeedback).mock.calls.length, 0, "工具不可执行不写记忆");
      assert.equal(ctx.reports.at(0)?.category, BUS_CATEGORY_NOT_RUN, BUS_NOT_RUN_MESSAGE);
    });

    it("exit 127 且 stderr 点名脚本内的命令 → 环境不可用（not-run），不是代码失败", async () => {
      const ctx = makeCtx();
      const root = makeProject("e127-inner");
      // 实测 `pnpm run check` 在 node_modules 缺失时对脚本里不存在的命令回 exit 127：
      // 缺的是**依赖/工具**，不是这段代码的错。按旧口径会逼模型去"修"一个根本没跑起来的检查，
      // 所以 0.1.14 起放宽为环境问题（只认 exit 126/127 + stderr 的"不可用"说法）。
      ctx.result = {
        exitCode: 127,
        stdout: { text: "", truncated: false },
        stderr: { text: "sh: /usr/local/bin/eslint: command not found", truncated: false },
      };
      applyWith(ctx);
      stopEdits(ctx, "s-127", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.followupCalls.length, 1, "没跑成也不能静默放过");
      const text = injectedText(ctx);
      assert.match(text, /未能执行/u, "127 是环境问题 → 按 not-run 上报");
      assert.match(text, /命令不存在/u);
      assert.ok(!text.includes("请修复上述问题"), "不得报成代码失败");
    });

    it("workspace 根的 package.json 里 scripts 不是对象 → 拿不到脚本信息 → 一条门禁都不给", async () => {
      const ctx = makeCtx();
      const root = path.join(
        tmpdir(),
        `qg-badscripts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, PKG_JSON), '{"name":"t","scripts":42}');
      writeFileSync(path.join(root, WORKSPACE_MANIFEST), "packages:\n  - .\n");
      writeFileSync(path.join(root, TSCONFIG), MINIMAL_TSCONFIG_JSON);
      scratch.push(root);
      applyWith(ctx);
      stopEdits(ctx, "s-scripts", [fileIn(root)]);
      await sleep(20);
      assert.equal(
        ctx.specs.length,
        0,
        "scripts 不是对象就是拿不到清单；workspace 根也没有 tsc 可以改用",
      );
    });

    it("文件系统根：向上探测到 / 即停（既不越界也不误报深仓）", async () => {
      const ctx = makeCtx();
      applyWith(ctx);
      const gateableAtRoot = existsSync("/package.json") && existsSync("/tsconfig.json");
      stopEdits(ctx, "s-rootfile", ["/x.ts"]);
      await sleep(20);
      assert.equal(
        ctx.specs.length,
        gateableAtRoot ? 1 : 0,
        "根目录没有清单时不该有门禁（walk 在 / 处停止）",
      );
    });

    it("清单所在的根紧挨着文件系统根：workspace 上溯到 / 之后停止，门禁仍然落在自己的根", async () => {
      const ctx = makeCtx();
      // 夹具走 tmpdir() 而不是字面量 `/tmp`：win32 上后者是「当前盘符根的 /tmp」，
      // 与 path.resolve 归一出来的原生路径不是同一个串，断言会拿两种字形相比。
      const root = path.join(
        tmpdir(),
        `qg-shallow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, PKG_JSON), '{"name":"t","scripts":{"check":"tsc"}}');
      writeFileSync(path.join(root, TSCONFIG), MINIMAL_TSCONFIG_JSON);
      scratch.push(root);
      applyWith(ctx);
      stopEdits(ctx, "s-shallow", [fileIn(root)]);
      await sleep(20);
      assert.equal(ctx.specs.at(0)?.workdir, root, "上溯未命中 workspace → 保持自己的根");
    });

    it("monorepo 子包编辑 → 上溯到 pnpm-workspace 根并跑全套 pnpm check", async () => {
      const ctx = makeCtx();
      const ws = path.join(
        tmpdir(),
        `qg-wsroot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      const sub = path.join(ws, PACKAGES_DIR, "admin");
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(ws, WORKSPACE_MANIFEST), WORKSPACE_PACKAGES_YAML);
      writeFileSync(path.join(ws, PKG_JSON), '{"name":"ws","scripts":{"check":"tsc"}}');
      writeFileSync(path.join(sub, PKG_JSON), '{"name":"admin"}');
      writeFileSync(path.join(sub, TSCONFIG), MINIMAL_TSCONFIG_JSON);
      scratch.push(ws);
      applyWith(ctx);
      stopEdits(ctx, "s-ws", [fileIn(sub)]);
      await sleep(20);
      assert.equal(ctx.specs.at(0)?.workdir, ws, "门禁升级到 workspace 根");
      assert.equal(ctx.specs.at(0)?.command, "pnpm --config.verify-deps-before-run=false check");
    });

    it("子包自己就是 workspace 根且声明了 check →门禁停在子包，不再上溯到外层的伞工作区", async () => {
      const ctx = makeCtx();
      const umbrella = path.join(
        tmpdir(),
        `qg-umbrella-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      const sub = path.join(umbrella, "repos", "web");
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(umbrella, WORKSPACE_MANIFEST), WORKSPACE_PACKAGES_YAML);
      writeFileSync(
        path.join(umbrella, PKG_JSON),
        '{"name":"umbrella","scripts":{"check":"pnpm -r check"}}',
      );
      writeFileSync(path.join(sub, WORKSPACE_MANIFEST), WORKSPACE_PACKAGES_YAML);
      writeFileSync(path.join(sub, PKG_JSON), '{"name":"web","scripts":{"check":"tsc"}}');
      scratch.push(umbrella);
      applyWith(ctx);
      stopEdits(ctx, "s-umbrella-sub", [fileIn(sub)]);
      await sleep(20);
      assert.equal(
        ctx.specs.at(0)?.workdir,
        sub,
        "最近的 workspace 根自己就能给出门禁，不再放大到伞工作区",
      );
      assert.equal(ctx.specs.at(0)?.command, "pnpm --config.verify-deps-before-run=false check");
    });

    it("workspace 根给不出门禁（没有 check 脚本、没有 tsconfig）→ 保留子包自己的 tsc门禁", async () => {
      const ctx = makeCtx();
      const ws = makeProject("wsnogate");
      // 外层去掉能给出门禁的那两样：只留 workspace 清单和没有 scripts 的 package.json
      rmSync(path.join(ws, TSCONFIG));
      writeFileSync(path.join(ws, PKG_JSON), WORKSPACE_PKG_NO_CHECK);
      writeFileSync(path.join(ws, WORKSPACE_MANIFEST), WORKSPACE_PACKAGES_YAML);
      const sub = path.join(ws, PACKAGES_DIR, SUB_PACKAGE);
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(sub, PKG_JSON), JSON.stringify({ name: SUB_PACKAGE }));
      writeFileSync(path.join(sub, TSCONFIG), MINIMAL_TSCONFIG_JSON);
      applyWith(ctx);
      // 同一个目录里的两个文件：同一个内层根只判一次，而且只登记一条门禁
      stopEdits(ctx, "s-wsnogate", [fileIn(sub), fileIn(sub, "b.ts")]);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "外层给不出门禁→ 不升级；子包的门禁只能出现一次");
      assert.equal(ctx.specs.at(0)?.workdir, sub, "门禁落在子包自己的根");
      assert.match(String(ctx.specs.at(0)?.command), /bin[\\/]tsc'? --noEmit$/u);
    });

    it("workspace 根只有 tsconfig、没有 check 脚本 → 不降级成 tsc，子包的门禁照常保留", async () => {
      // solution-style 的 tsconfig（files: [] + references）在 `tsc --noEmit` 下不检查任何
      // 子工程、直接退 0；把它当成外层的门禁会让整棵 workspace 永远通过，还会顶掉子包自己的门禁。
      const ctx = makeCtx();
      const ws = makeProject("wstsconfig");
      writeFileSync(path.join(ws, PKG_JSON), WORKSPACE_PKG_NO_CHECK);
      writeFileSync(path.join(ws, WORKSPACE_MANIFEST), WORKSPACE_PACKAGES_YAML);
      const sub = path.join(ws, PACKAGES_DIR, SUB_PACKAGE);
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(sub, PKG_JSON), JSON.stringify({ name: SUB_PACKAGE }));
      writeFileSync(path.join(sub, TSCONFIG), MINIMAL_TSCONFIG_JSON);
      applyWith(ctx);
      stopEdits(ctx, "s-wstsconfig", [fileIn(sub)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "外层不发那种永远通过的门禁，子包的门禁只出现一次");
      assert.equal(ctx.specs.at(0)?.workdir, sub, "门禁落在子包自己的根");
      assert.match(String(ctx.specs.at(0)?.command), /bin[\\/]tsc'? --noEmit$/u);
    });

    it("内外层都给不出门禁→ 一条门禁都不给（信息缺失时不替项目猜）", async () => {
      const ctx = makeCtx();
      const ws = makeProject("wsnone");
      rmSync(path.join(ws, TSCONFIG));
      writeFileSync(path.join(ws, PKG_JSON), WORKSPACE_PKG_NO_CHECK);
      writeFileSync(path.join(ws, WORKSPACE_MANIFEST), WORKSPACE_PACKAGES_YAML);
      const sub = path.join(ws, PACKAGES_DIR, SUB_PACKAGE);
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(sub, PKG_JSON), JSON.stringify({ name: SUB_PACKAGE }));
      applyWith(ctx);
      stopEdits(ctx, "s-wsnone", [fileIn(sub)]);
      await sleep(20);
      assert.equal(ctx.specs.length, 0);
      assert.equal(ctx.followupCalls.length, 0);
    });

    it("非编辑类 tool/call（read/grep）不记入累加器", async () => {
      const ctx = makeCtx();
      const root = makeProject("nonedit");
      applyWith(ctx);
      const log: unknown[] = [
        { type: "tool/call", data: { name: "read", arguments: '{"file_path":"/w/a.ts"}' } },
        { type: "tool/call", data: { name: "grep", arguments: "not-json" } },
        editEvent(fileIn(root)),
      ];
      stop(ctx, makeAgent(ctx, "s-nonedit", log), 1);
      await sleep(20);
      assert.equal(ctx.specs.length, 1, "只有真的编辑事件才触发门禁");
      assert.equal(ctx.specs.at(0)?.workdir, root);
    });

    it("单回合编辑数超过累加器上限：淘汰数按会话可观测", async () => {
      const ctx = makeCtx();
      const root = makeProject("cap");
      applyWith(ctx);
      const many: string[] = [];
      for (let idx = 0; idx < 502; idx += 1) {
        many.push(fileIn(root, `f${idx}.ts`));
      }
      const log = capture();
      try {
        stopEdits(ctx, "s-cap", many);
        await sleep(60);
      } finally {
        log.restore();
      }
      assert.ok(
        log.lines.some((line) => line.includes("evicted from accumulator cap")),
        "按容量淘汰必须能被观察到（旧实现会静默丢根）",
      );
      assert.ok(
        log.lines.some((line) => line.includes("s-cap")),
        "计数归到本会话名下",
      );
    });
  });
});
