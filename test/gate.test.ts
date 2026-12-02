// lib/accumulator + lib/gate-detect 单元测试。
// accumulator：tool/result 事件流里收集本回合编辑过的代码文件（ECC post-edit-accumulator 移植）。
// gate-detect：项目根 → 自动探测该跑哪条质量门禁命令（ECC stop-format-typecheck 的按项目分组思路）。
import { describe, it, beforeEach } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { EDIT_TOOLS, EditAccumulator } from "../lib/accumulator.ts";
import { detectGate, parseTsDiagnostics } from "../lib/gate-detect.ts";
import type { ProjectRoot } from "../lib/gate-detect.ts";

// 夹具里用的文件名（用例里的「根目录下有哪些文件、编辑了哪个文件」）。本包实现没有导出这些
// 名字（gate-detect 按字面量比对清单），故这里是**测试自有**的期望值常量，不是实现常量
// 的别名——断言不会退化成同义反复。
/** 根目录下的 npm 清单名。 */
const PKG_JSON = "package.json";
const UNKNOWN_ROOT = "/w/unknown";
const UNDECLARED_ROOT = "/w/undeclared";
/** 根目录下的 pnpm workspace 清单名。 */
const WORKSPACE_MANIFEST = "pnpm-workspace.yaml";
/** 根目录下的 Rust 清单名。 */
const CARGO_MANIFEST = "Cargo.toml";
/** 根目录下的 Python 工程元数据文件名（ruff 段的宿主）。 */
const PYPROJECT = "pyproject.toml";
/** 根目录下的 TypeScript 配置名（给出 tsc 这条门禁的必要条件）。 */
const TSCONFIG = "tsconfig.json";
/** 同时声明 ruff format 与 black 的夹具根：两条格式化器互相判红，不能叠加。 */
const PY_BLACK_ROOT = "/w/py-black";
/**
 * 记录编辑那几条用例的夹具路径，按当前平台的分隔符拼出来。
 *
 * `EditAccumulator.note()` 会 `path.normalize` 入参，Windows 上写死的 `/w/a.ts` 归一成
 * `\w\a.ts`——把 POSIX 的写法放进期望值，断言就只在一半平台上成立（windows 那格里失败的六条正是
 * 这么来的）。两侧都用同一种写法之后，normalize 就成了原样返回，去重与淘汰顺序的判据不因此变松。
 */
function wPath(...parts: string[]): string {
  return path.join("/w", ...parts);
}

/** 记录编辑那几条用例里那个「编辑过的 TS 源码」路径。 */
const EDITED_TS_FILE = wPath("src", "a.ts");

describe("EditAccumulator：记录本回合编辑过的文件", () => {
  let acc: EditAccumulator;

  beforeEach(() => {
    acc = new EditAccumulator();
  });

  it("记 edit/write 的 file_path，drain 时去重返回并清空", () => {
    acc.note("edit", wPath("a.ts"));
    acc.note("edit", wPath("a.ts"));
    acc.note("write", wPath("b.rs"));
    assert.deepEqual(acc.drain(), [wPath("a.ts"), wPath("b.rs")]);
    assert.deepEqual(acc.drain(), [], "清空后再次 drain 为空（防重复批处理）");
  });

  it("非编辑工具不记；空路径不记", () => {
    acc.note("bash", "/w/x");
    acc.note("edit", "");
    acc.note("edit", undefined);
    assert.deepEqual(acc.drain(), []);
  });

  it("str_replace_editor 会记录（几种编辑器并存时不漏记）", () => {
    acc.note("str_replace_editor", wPath("a.ts"));
    acc.note("edit", wPath("b.ts"));
    assert.deepEqual(acc.drain(), [wPath("a.ts"), wPath("b.ts")]);
  });

  it("只记代码和配置的扩展名（md、txt、png 等忽略——它们不需要跑门禁）", () => {
    acc.note("edit", EDITED_TS_FILE);
    acc.note("edit", "/w/b.md");
    acc.note("edit", "/w/c.png");
    acc.note("edit", wPath("d.json"));
    acc.note("edit", wPath("e.rs"));
    assert.deepEqual(acc.drain(), [EDITED_TS_FILE, wPath("d.json"), wPath("e.rs")]);
  });

  it("容量上限：超出淘汰最旧（防超长回合内存膨胀）", () => {
    const small = new EditAccumulator({ maxFiles: 2 });
    small.note("edit", wPath("1.ts"));
    small.note("edit", wPath("2.ts"));
    small.note("edit", wPath("3.ts"));
    const drained = small.drain();
    assert.equal(drained.length, 2);
    assert.ok(!drained.includes(wPath("1.ts")), "最旧的被淘汰");
  });

  it("重复编辑要把顺序刷到最近（否则反复编辑的文件最早被淘汰）", () => {
    const small = new EditAccumulator({ maxFiles: 2 });
    small.note("edit", wPath("1.ts"));
    small.note("edit", wPath("2.ts"));
    // 再编辑一次 1.ts → 它变成最新，被淘汰的应是 2.ts
    small.note("edit", wPath("1.ts"));
    small.note("edit", wPath("3.ts"));
    assert.deepEqual(small.drain(), [wPath("1.ts"), wPath("3.ts")]);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["负数", -1],
    ["0", 0],
    ["小数", 2.5],
  ])("非法的 maxFiles（%s）改用默认值：照常记录、不淘汰", (_label, bad) => {
    // 归一化之前这几种入参各自出问题：NaN 和 Infinity 让 `size >= maxFiles` 永远不成立（永不淘汰、
    // Set 无限增长），负数每次 note 都淘汰一项，0 让容量实际变成 1。合法值为正整数，其余按"没给"处理。
    const acc2 = new EditAccumulator({ maxFiles: bad });
    for (let i = 0; i < 10; i += 1) {
      acc2.note("edit", `/w/${String(i)}.ts`);
    }
    assert.equal(acc2.droppedCount(), 0, "默认上限远大于 10，不应产生淘汰");
    assert.equal(acc2.drain().length, 10);
  });

  it("容量淘汰计数可查 droppedCount（drain 后清零，host 侧 warn 用）", () => {
    const small = new EditAccumulator({ maxFiles: 2 });
    small.note("edit", wPath("1.ts"));
    small.note("edit", wPath("2.ts"));
    assert.equal(small.droppedCount(), 0);
    small.note("edit", wPath("3.ts"));
    assert.equal(small.droppedCount(), 1);
    assert.deepEqual(small.drain(), [wPath("2.ts"), wPath("3.ts")]);
    assert.equal(small.droppedCount(), 0, "drain 后计数清零");
  });

  it("accumulator 的 EDIT_TOOLS 是 host 与累加器共用的唯一来源", () => {
    // host.ts 的 isEditTool 取的是同一个集合：两边各写一份时，新增编辑器工具只改一侧就会
    // 悄悄不一致（只改 host 则累加器漏记，只改累加器则 host 根本不会调用 note）。
    assert.deepEqual([...EDIT_TOOLS].toSorted(), [
      "apply_patch",
      "edit",
      "str_replace_editor",
      "write",
    ]);
  });
});

describe("gate-detect：自动探测项目该跑哪条门禁命令", () => {
  it("pnpm-workspace + package.json + 已声明 check 脚本 → pnpm check", () => {
    const roots: ProjectRoot[] = [
      {
        root: "/w/wukil",
        files: [PKG_JSON, WORKSPACE_MANIFEST, "src/a.ts"],
        scripts: ["build", "check"],
      },
    ];
    assert.deepEqual(detectGate(roots), [{ root: "/w/wukil", command: ["pnpm", "check"] }]);
  });

  it("纯 Rust 项目（Cargo.toml）→ cargo check + cargo test --no-run", () => {
    const roots: ProjectRoot[] = [{ root: "/w/rs", files: [CARGO_MANIFEST, "src/main.rs"] }];
    assert.deepEqual(detectGate(roots), [
      { root: "/w/rs", command: ["cargo", "check"] },
      { root: "/w/rs", command: ["cargo", "test", "--no-run"] },
    ]);
  });

  it("pyproject.toml 里有 [tool.ruff] 段 → ruff check", () => {
    const roots: ProjectRoot[] = [
      { root: "/w/py", files: [PYPROJECT, "src/a.py"], ruffConfigured: true },
    ];
    assert.deepEqual(detectGate(roots), [{ root: "/w/py", command: ["ruff", "check", "."] }]);
  });

  it("pyproject.toml 里有 [tool.ruff.format] 段 → 追加 ruff format --check", () => {
    // 格式化门禁是独立声明：只开 ruff lint 的工程不该被 format 判红。
    const roots: ProjectRoot[] = [
      {
        root: "/w/py-fmt",
        files: [PYPROJECT, "src/a.py"],
        ruffConfigured: true,
        ruffFormatConfigured: true,
      },
    ];
    assert.deepEqual(detectGate(roots), [
      { root: "/w/py-fmt", command: ["ruff", "check", "."] },
      { root: "/w/py-fmt", command: ["ruff", "format", "--check", "."] },
    ]);
    // 同时声明 black 时不叠加 ruff format：两套格式化器互相判红。
    const withBlack: ProjectRoot = {
      root: PY_BLACK_ROOT,
      files: [PYPROJECT, "src/a.py"],
      ruffConfigured: true,
      ruffFormatConfigured: true,
      blackConfigured: true,
    };
    assert.deepEqual(detectGate([withBlack]), [
      { root: PY_BLACK_ROOT, command: ["ruff", "check", "."] },
      { root: PY_BLACK_ROOT, command: ["black", "--check", "."] },
    ]);
  });

  it("同一 root 重复出现只产出一门（去重责任在本函数，不假定调用方已归一）", () => {
    const roots: ProjectRoot[] = [
      { root: "/w/dup", files: [PKG_JSON, TSCONFIG] },
      { root: "/w/dup", files: [PKG_JSON, TSCONFIG] },
    ];
    assert.deepEqual(detectGate(roots), [{ root: "/w/dup", command: ["tsc", "--noEmit"] }]);
  });

  it("只有 ruff.toml（没有 pyproject）→ 同样给出 ruff 这条门禁（ruff.toml 在 ROOT_MARKERS 里，只认它的工程找得到项目根）", () => {
    const roots: ProjectRoot[] = [{ root: "/w/py2", files: ["ruff.toml", "a.py"] }];
    assert.deepEqual(detectGate(roots), [{ root: "/w/py2", command: ["ruff", "check", "."] }]);
  });

  it("pyproject.toml 在但没有 ruff 段 → 不给 ruff 这条门禁（不再报假失败）", () => {
    // pyproject.toml 不是 ruff 的配置标记，只是 Python 工程最常见的元数据文件。
    // 只写 [project]、lint 交给 pytest-flake8 / pylint 的工程大量存在；对它们发
    // `ruff check .`，宿主 PATH 上只要有 ruff，就会拿默认规则集判一个从未声明用
    // ruff 的项目，再把结果经同一个注入通道当成真实缺陷。
    const roots: ProjectRoot[] = [
      { root: "/w/py3", files: [PYPROJECT, "src/a.py"], ruffConfigured: false },
    ];
    assert.deepEqual(detectGate(roots), []);
  });

  it("pyproject.toml 存在但 ruff 的配置信息读不到（undefined）→ 不猜，不给 ruff 这条门禁", () => {
    const roots: ProjectRoot[] = [{ root: "/w/py4", files: ["pyproject.toml", "a.py"] }];
    assert.deepEqual(detectGate(roots), []);
  });

  it("TypeScript 项目（package.json + tsconfig.json，无 workspace）→ tsc --noEmit", () => {
    const roots: ProjectRoot[] = [{ root: "/w/ts", files: [PKG_JSON, TSCONFIG, "index.ts"] }];
    assert.deepEqual(detectGate(roots), [{ root: "/w/ts", command: ["tsc", "--noEmit"] }]);
  });

  it("workspace 根没有声明 check 脚本时不降级到 tsc（solution-style 的 tsconfig 下会永远通过）", () => {
    // workspace 根的 tsconfig 多为 files: [] + references：`tsc --noEmit` 不构建被引用的
    // 子工程，直接退 0。对这种根给 tsc 等于加一条永远通过的门禁，还会让 rootForFile 把子包
    // 自己的门禁顶掉——所以「什么声明都没有」就按没有门禁处理。
    const roots: ProjectRoot[] = [
      { root: "/w/ws-empty", files: [PKG_JSON, WORKSPACE_MANIFEST, TSCONFIG] },
    ];
    assert.deepEqual(detectGate(roots), []);
  });

  it("多个项目根各得各的门禁命令（互不影响，同一根可以有多条）", () => {
    const roots: ProjectRoot[] = [
      { root: "/w/a", files: [PKG_JSON, TSCONFIG, "x.ts"] },
      { root: "/w/b", files: [CARGO_MANIFEST, "x.rs"] },
    ];
    const gates = detectGate(roots);
    assert.equal(gates.length, 3);
    assert.deepEqual(gates[0]?.command, ["tsc", "--noEmit"]);
    assert.deepEqual(gates[1]?.command, ["cargo", "check"]);
    assert.deepEqual(gates[2]?.command, ["cargo", "test", "--no-run"]);
  });

  it("没有清单文件的目录 → 没有门禁命令（空的配置项跳过）", () => {
    const roots: ProjectRoot[] = [{ root: "/w/none", files: ["readme.md", "x.txt"] }];
    assert.deepEqual(detectGate(roots), []);
  });

  it("项目声明优先：workspace 根声明了 check 时，探测出的第一条（也是唯一一条）门禁是 pnpm check", () => {
    const roots: ProjectRoot[] = [
      {
        root: "/w/mix",
        files: [PKG_JSON, WORKSPACE_MANIFEST, CARGO_MANIFEST, "a.ts"],
        scripts: ["check"],
      },
    ];
    assert.deepEqual(detectGate(roots)[0]?.command, ["pnpm", "check"]);
  });

  it("混合根不再按语言二选一：Rust/Python/TS 各自的门禁都保留", () => {
    const rustPy = detectGate([
      {
        root: "/w/rust-py",
        files: [CARGO_MANIFEST, PYPROJECT, "a.py"],
        ruffConfigured: true,
      },
    ]);
    assert.deepEqual(
      rustPy.map((gate) => gate.command),
      [
        ["cargo", "check"],
        ["cargo", "test", "--no-run"],
        ["ruff", "check", "."],
      ],
    );
    const pyTs = detectGate([
      {
        root: "/w/py-ts",
        files: [PYPROJECT, PKG_JSON, TSCONFIG, "a.py"],
        ruffConfigured: true,
      },
    ]);
    assert.deepEqual(
      pyTs.map((gate) => gate.command),
      [
        ["tsc", "--noEmit"],
        ["ruff", "check", "."],
      ],
    );
  });

  it("空输入安全", () => {
    assert.deepEqual(detectGate([]), []);
  });
});

describe("gate-detect：files 为根目录相对名", () => {
  it("相对名匹配清单（绝对路径输入不匹配——归并由 host 层负责）", () => {
    const roots: ProjectRoot[] = [{ root: "/w", files: [PKG_JSON, TSCONFIG] }];
    assert.deepEqual(detectGate(roots)[0]?.command, ["tsc", "--noEmit"]);
    // 绝对路径输入不触发（防御：探测只认相对名）
    const abs: ProjectRoot[] = [{ root: "/w", files: ["/w/package.json"] }];
    assert.deepEqual(detectGate(abs), []);
    // 嵌套同名清单同样不被当成根清单：只认根目录级的精确名（包含式判断会在这里红）。
    const nested: ProjectRoot[] = [
      { root: "/w", files: ["src/package.json", "src/tsconfig.json"] },
    ];
    assert.deepEqual(detectGate(nested), []);
  });
});

describe("gate-detect：不再报假失败（曾把 HOME 下 npm init 的空壳当成项目）", () => {
  it("只有 package.json、没有 tsconfig.json → 不给 tsc 这条门禁（HOME 下 npm init 的空壳）", () => {
    // 实测事故：主目录下的 package.json 是 npm init 空壳（无 tsconfig），
    // 被当成 TS 项目给出 tsc门禁→ 没有配置可读 → 注入一次假失败。tsconfig 是必要条件。
    const roots: ProjectRoot[] = [{ root: "/home/dev", files: [PKG_JSON] }];
    assert.deepEqual(detectGate(roots), []);
  });

  it("tsconfig.json 是给出 tsc门禁的必要条件（只有 package.json 不够）", () => {
    assert.deepEqual(detectGate([{ root: "/w", files: [PKG_JSON] }]), []);
    assert.deepEqual(detectGate([{ root: "/w", files: [TSCONFIG] }]), []);
    assert.deepEqual(detectGate([{ root: "/w", files: [PKG_JSON, TSCONFIG] }])[0]?.command, [
      "tsc",
      "--noEmit",
    ]);
  });

  it("workspace 的门禁命令不受 tsconfig 要求影响（只要声明了 check 脚本）", () => {
    const workspaceRoot: ProjectRoot = {
      root: "/w",
      files: [PKG_JSON, WORKSPACE_MANIFEST],
      scripts: ["check"],
    };
    assert.deepEqual(detectGate([workspaceRoot])[0]?.command, ["pnpm", "check"]);
  });
});

// 探测这条底线是「不要注入假失败」：`pnpm check` 只在根 package.json 真的声明了 check 脚本时
// 才提议。没有 check 脚本的 pnpm 工程是绝大多数，而 `pnpm check` 会以
// 「Command "check" not found」非零退出 —— 本包把门禁失败当成真实的质量缺陷去开新回合注入
// 修复指令，于是「工程没问题的前提下被要求去修一个不存在的脚本」。
describe("gate-detect：pnpm check 必须有已声明的 check 脚本", () => {
  it("workspace 根的 scripts 里没有 check → 一条门禁都不给（不降级到 tsc）", () => {
    const roots: ProjectRoot[] = [
      {
        root: "/w/nocheck",
        files: [PKG_JSON, WORKSPACE_MANIFEST, TSCONFIG],
        scripts: ["build", "test"],
      },
    ];
    // 即使根上有 tsconfig 也不发 tsc：workspace 根的 tsconfig 多为 solution-style
    // （files: [] + references），`tsc --noEmit` 一个子工程都不检查就退 0。
    assert.deepEqual(detectGate(roots), []);
  });

  it("scripts 信息缺失（undefined：package.json 读不到、JSON 坏了、没有 scripts 字段）→ 不给 pnpm check", () => {
    // 保守的做法是拿不到信息时**不猜**。给一条没有依据的门禁= 给一条很可能在命令层面就失败
    // 的门禁；少给一次门禁只是少一次自动核验，用户可以自己跑。
    const roots: ProjectRoot[] = [
      { root: UNKNOWN_ROOT, files: [PKG_JSON, WORKSPACE_MANIFEST, CARGO_MANIFEST] },
    ];
    assert.deepEqual(detectGate(roots), [
      { root: UNKNOWN_ROOT, command: ["cargo", "check"] },
      { root: UNKNOWN_ROOT, command: ["cargo", "test", "--no-run"] },
    ]);
  });

  it("空 scripts 清单（package.json 有 scripts 之外的形态）同样不发 pnpm check", () => {
    assert.deepEqual(
      detectGate([{ root: "/w/empty", files: [PKG_JSON, WORKSPACE_MANIFEST], scripts: [] }]),
      [],
    );
  });

  it("名字相近的脚本（check:ci、typecheck、precheck）不等于 check → 不给门禁命令", () => {
    // includes("check") / startsWith("check") 这类退化实现会把它们当成合法依据，
    // 而 pnpm 会以 Command "check" not found 退出——正是本节要压住的假失败。
    assert.deepEqual(
      detectGate([
        {
          root: "/w/approx",
          files: [PKG_JSON, WORKSPACE_MANIFEST],
          scripts: ["check:ci", "typecheck", "precheck"],
        },
      ]),
      [],
    );
  });
});

describe("accumulator：.sh 不记录（内置检查器没有稳定的 shell 脚本门禁）", () => {
  it("相邻的扩展名和 edit 路径一样，都不计入待门禁的文件", () => {
    const acc = new EditAccumulator();
    acc.note("write", "/home/dev/.dsh/run-all-tests.sh");
    acc.note("edit", "/home/dev/.dsh/run.sh");
    acc.note("write", "/home/dev/.dsh/run.bash");
    acc.note("write", "/home/dev/.dsh/run.zsh");
    acc.note("edit", EDITED_TS_FILE);
    assert.deepEqual(acc.drain(), [EDITED_TS_FILE]);
  });

  it("其余代码和配置的扩展名仍然照常记录", () => {
    const acc = new EditAccumulator();
    for (const filePath of [
      wPath("a.ts"),
      "/w/b.tsx",
      "/w/c.mjs",
      "/w/d.rs",
      "/w/e.py",
      "/w/f.json",
      "/w/g.yaml",
      "/w/h.yml",
      "/w/i.toml",
    ]) {
      acc.note("edit", filePath);
    }
    assert.equal(acc.drain().length, 9);
  });
});

describe("gate-detect：project references 与用户配置脚本", () => {
  it("带 references 的成员包不再发 tsc（包级 --noEmit 必然 TS6305）", () => {
    // 实测：composite + references 的工程上 `tsc --noEmit` 报 TS6305（输出文件未构建），
    // 即使依赖装好也修不好——这是"这个包单独跑 tsc 的前提不成立"，不是代码错误。
    const roots: ProjectRoot[] = [
      { root: "/w/ref", files: [PKG_JSON, TSCONFIG], tsconfigReferences: true },
    ];
    assert.deepEqual(detectGate(roots), []);
  });

  it("没有 references（显式 false / 缺信息）→ 仍给 tsc，既有行为不变", () => {
    const explicit: ProjectRoot[] = [
      { root: "/w/ref0", files: [PKG_JSON, TSCONFIG], tsconfigReferences: false },
    ];
    assert.deepEqual(detectGate(explicit)[0]?.command, ["tsc", "--noEmit"]);
    const unknown: ProjectRoot[] = [{ root: "/w/ref1", files: [PKG_JSON, TSCONFIG] }];
    assert.deepEqual(detectGate(unknown)[0]?.command, ["tsc", "--noEmit"]);
  });

  it("用户配置的脚本只在根 package.json 真声明时执行 `pnpm run <名字>`", () => {
    const declared: ProjectRoot[] = [
      { root: "/w/scripts", files: [PKG_JSON, "a.ts"], scripts: ["check:all", "verify"] },
    ];
    assert.deepEqual(detectGate(declared, ["check:all"]), [
      { root: "/w/scripts", command: ["pnpm", "run", "check:all"] },
    ]);
  });

  it("未声明的脚本名被忽略（不替项目编命令，回落到别的门禁）", () => {
    const roots: ProjectRoot[] = [
      { root: UNDECLARED_ROOT, files: [PKG_JSON, CARGO_MANIFEST], scripts: ["build"] },
    ];
    assert.deepEqual(detectGate(roots, ["check:all"]), [
      { root: UNDECLARED_ROOT, command: ["cargo", "check"] },
      { root: UNDECLARED_ROOT, command: ["cargo", "test", "--no-run"] },
    ]);
  });

  it("脚本名形状不安全（路径穿越）一律不进入 argv", () => {
    const roots: ProjectRoot[] = [
      { root: "/w/unsafe", files: [PKG_JSON, TSCONFIG], scripts: ["../../evil"] },
    ];
    assert.deepEqual(detectGate(roots, ["../../evil"]), [
      { root: "/w/unsafe", command: ["tsc", "--noEmit"] },
    ]);
  });

  it("优先级：workspace 声明的 check 高于用户脚本；用户脚本高于 cargo/ruff/tsc", () => {
    const workspaceFirst = detectGate(
      [
        {
          root: "/w/order",
          files: [PKG_JSON, WORKSPACE_MANIFEST, CARGO_MANIFEST],
          scripts: ["check", "all"],
        },
      ],
      ["all"],
    );
    assert.deepEqual(workspaceFirst[0]?.command, ["pnpm", "check"]);
    const scriptBeforeCargo = detectGate(
      [{ root: "/w/order2", files: [PKG_JSON, CARGO_MANIFEST], scripts: ["all"] }],
      ["all"],
    );
    assert.deepEqual(scriptBeforeCargo[0]?.command, ["pnpm", "run", "all"]);
  });

  it("多个配置脚本时取第一个可用项（同一优先级内先到先得）", () => {
    const roots: ProjectRoot[] = [
      { root: "/w/multi", files: [PKG_JSON], scripts: ["verify", "all"] },
    ];
    assert.deepEqual(detectGate(roots, ["missing", "verify", "all"])[0]?.command, [
      "pnpm",
      "run",
      "verify",
    ]);
  });
});

describe("parseTsDiagnostics", () => {
  it("认得出 tsc 默认输出里的诊断，其它行一律跳过", () => {
    const text = [
      "src/a.ts(12,5): error TS2322: Type 'string' is not assignable.",
      "",
      "src/b.ts(7,1): warning TS6133: 'x' is declared but its value is never read.",
      "Found 2 errors.",
    ].join("\n");
    assert.deepEqual(parseTsDiagnostics(text), [
      { path: "src/a.ts", line: 12, message: "Type 'string' is not assignable." },
      { path: "src/b.ts", line: 7, message: "'x' is declared but its value is never read." },
    ]);
  });

  it("messageMax 截断正文、limit 截断条数", () => {
    const text = ["a.ts(1,1): error TS1: msg-1", "b.ts(2,1): error TS2: msg-2"].join("\n");
    assert.deepEqual(parseTsDiagnostics(text, { messageMax: 4, limit: 1 }), [
      { path: "a.ts", line: 1, message: "msg-" },
    ]);
  });

  it("没有诊断行时返回空表（不猜路径与行号）", () => {
    assert.deepEqual(parseTsDiagnostics("exit=1\nstdout: nothing"), []);
  });
});
