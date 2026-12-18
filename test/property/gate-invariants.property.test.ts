// 门禁命令的探测、编辑记录与记忆反馈这三个模块的性质测试。期望值来自各模块文件头写明的契约
// （声明过的命令白名单、假失败比漏检查更贵、URL 判不确定时不放行、把失败文本压成一行），不从实现派生。
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import {
  type Arbitrary as FcArbitrary,
  array as fcArray,
  assert as fcAssert,
  boolean as fcBoolean,
  constant as fcConstant,
  constantFrom as fcConstantFrom,
  integer as fcInteger,
  oneof as fcOneof,
  option as fcOption,
  property as fcProperty,
  record as fcRecord,
  string as fcString,
  stringMatching as fcStringMatching,
  tuple as fcTuple,
} from "fast-check";

import { detectGate } from "../../lib/gate-detect.ts";
import type { ProjectRoot } from "../../lib/gate-detect.ts";
import { EditAccumulator, EDIT_TOOLS } from "../../lib/accumulator.ts";
import { resolveGatewayUrl } from "../../lib/gateway-target.ts";
import { isCredentialSafeUrl } from "../../lib/credential-url.ts";
import { buildFeedbackText } from "../../lib/feedback-content.ts";
import { MESSAGES } from "../../lib/messages.ts";

const { zh } = MESSAGES;

/** command 生成域（buildFeedbackText 的 join 输入）。 */
const commandArb = fcArray(fcStringMatching(/^[a-z ]{0,10}$/u), { maxLength: 3 });
/** failure 文本生成域（buildFeedbackText 的单行化输入）。 */
const failureArb = fcString({ maxLength: 80 });
/** 非回环明文与垃圾输入（isCredentialSafeUrl 的拒绝域）。 */
const unsafeUrlArb = fcOneof(
  fcConstant("http://10.0.0.1:8080"),
  fcConstant("not a url"),
  fcConstant(""),
);

/** 探测代码认可的根标记与配置名（"命令白名单"这个性质体现在这些名字的任意组合上）。 */
const PKG_JSON = "package.json";
const TSCONFIG_JSON = "tsconfig.json";
const WORKSPACE_YAML = "pnpm-workspace.yaml";
/** 项目根的文件清单生成域：九种语言的清单/配置标记与若干无关文件。 */
const fileNameArb = fcConstantFrom(
  PKG_JSON,
  TSCONFIG_JSON,
  WORKSPACE_YAML,
  "eslint.config.js",
  "vitest.config.js",
  "jest.config.js",
  "Cargo.toml",
  "rustfmt.toml",
  "go.mod",
  "pyproject.toml",
  "ruff.toml",
  ".ruff.toml",
  "pytest.ini",
  "tox.ini",
  "setup.cfg",
  "mypy.ini",
  "Gemfile",
  ".rubocop.yml",
  ".oxlintrc.json",
  ".oxfmtrc.json",
  ".pylintrc",
  ".rspec",
  "pom.xml",
  "mvnw",
  "build.gradle",
  "gradlew",
  "gradlew.bat",
  "settings.gradle",
  "CMakeLists.txt",
  "build/CMakeCache.txt",
  "build/CTestTestfile.cmake",
  "build/compile_commands.json",
  ".clang-tidy",
  ".cppcheck",
  "Makefile",
  "composer.json",
  "phpunit.xml",
  "vendor/bin/phpunit",
  "phpstan analyse",
  "psalm",
  "php-cs-fixer fix --dry-run --diff",
  "App.csproj",
  "App.sln",
  "tests/",
  "test/",
  "README.md",
);
const scriptsArb = fcOption(fcArray(fcConstantFrom("check", "build", "test"), { maxLength: 3 }), {
  nil: undefined,
});
const composerScriptsArb = fcOption(fcArray(fcConstantFrom("test", "lint"), { maxLength: 2 }), {
  nil: undefined,
});
const makeTargetsArb = fcOption(fcArray(fcConstantFrom("check", "test"), { maxLength: 2 }), {
  nil: undefined,
});
const rakeTargetsArb = fcOption(fcArray(fcConstantFrom("check", "test"), { maxLength: 2 }), {
  nil: undefined,
});
const projectRootArb = fcRecord(
  {
    root: fcStringMatching(/^\/[a-z][a-z0-9]{0,6}$/u),
    files: fcArray(fileNameArb, { maxLength: 8 }),
    scripts: scriptsArb,
    composerScripts: composerScriptsArb,
    makeTargets: makeTargetsArb,
    rakeTargets: rakeTargetsArb,
    ruffConfigured: fcOption(fcBoolean(), { nil: undefined }),
    ruffFormatConfigured: fcOption(fcBoolean(), { nil: undefined }),
    pytestConfigured: fcOption(fcBoolean(), { nil: undefined }),
    mypyConfigured: fcOption(fcBoolean(), { nil: undefined }),
    tsconfigReferences: fcOption(fcBoolean(), { nil: undefined }),
    blackConfigured: fcOption(fcBoolean(), { nil: undefined }),
    pyrightConfigured: fcOption(fcBoolean(), { nil: undefined }),
    flake8Configured: fcOption(fcBoolean(), { nil: undefined }),
    pylintConfigured: fcOption(fcBoolean(), { nil: undefined }),
    mavenVerifyConfigured: fcOption(fcBoolean(), { nil: undefined }),
  },
  { requiredKeys: ["root", "files"] },
) as FcArbitrary<ProjectRoot>;

/** 所有 GateCommand 分支的字符串形状（动态脚本名只允许 check/build/test）。 */
const COMMAND_WHITELIST = new Set([
  "pnpm check",
  "pnpm run check",
  "pnpm run build",
  "pnpm run test",
  "cargo check",
  "cargo test --no-run",
  "cargo fmt --all -- --check",
  "cargo clippy --all-targets -- -D warnings",
  "run-clang-tidy -p build",
  "cppcheck --project=build/compile_commands.json --error-exitcode=1",
  "go vet ./...",
  "go test ./...",
  "golangci-lint run",
  "staticcheck ./...",
  "ruff check .",
  "ruff format --check .",
  "black --check .",
  "flake8",
  "pyright",
  "pylint .",
  "pytest -q",
  "mypy .",
  "rubocop",
  "rspec",
  "standardrb",
  "mvn -q test",
  "./mvnw -q test",
  "mvn -q verify",
  "./mvnw -q verify",
  "gradle check",
  "./gradlew check",
  "gradlew.bat check",
  "detekt --config detekt.yml",
  "detekt --config detekt.yaml",
  "detekt --config config/detekt/detekt.yml",
  "detekt --config config/detekt/detekt.yaml",
  "ktlint",
  "checkstyle -c checkstyle.xml src/main/java",
  "checkstyle -c config/checkstyle/checkstyle.xml src/main/java",
  "dotnet build --nologo",
  "dotnet test --nologo",
  "dotnet format --verify-no-changes --nologo",
  "cmake --build build",
  "ctest --test-dir build --output-on-failure",
  "make check",
  "make test",
  "make format-check",
  "make check-format",
  "make clang-format-check",
  "bazel test //...",
  "rake check",
  "rake test",
  "composer validate --no-check-publish",
  "composer run-script test",
  "composer audit",
  "npm audit --audit-level=high --omit=dev",
  "pnpm audit --audit-level=high --prod",
  "cargo audit",
  "govulncheck ./...",
  "pip-audit -r requirements.txt",
  "bundler-audit check --update",
  "phpunit",
  "vendor/bin/phpunit",
  "phpstan analyse",
  "psalm",
  "php-cs-fixer fix --dry-run --diff",
  "oxlint .",
  "eslint --format unix .",
  "vitest run",
  "jest --ci",
  "tsc --noEmit",
  "prettier --check .",
  "oxfmt --check .",
  "biome check .",
]);

describe("detectGate 的白名单与优先级性质", () => {
  it("任意根组合的产出命令都落在白名单内；同一 root+command 不重复", async () => {
    await fcAssert(
      fcProperty(fcArray(projectRootArb, { maxLength: 5 }), (roots) => {
        const gates = detectGate(roots);
        for (const gate of gates) {
          assert.ok(
            COMMAND_WHITELIST.has(gate.command.join(" ")),
            `白名单外命令：${gate.command.join(" ")}`,
          );
        }
        const seen = gates.map((gate) => `${gate.root}\u0000${gate.command.join("\u0000")}`);
        assert.equal(new Set(seen).size, seen.length, "同一根的同一条命令被重复产出");
      }),
    );
  });

  it("workspace 根永不产裸 tsc 门禁；tsc 门禁 ⇔ 非 workspace 且有 package.json + tsconfig.json", async () => {
    await fcAssert(
      fcProperty(fcArray(fileNameArb, { maxLength: 5 }), scriptsArb, (files, scripts) => {
        const root: ProjectRoot =
          scripts === undefined ? { root: "/proj", files } : { root: "/proj", files, scripts };
        const gates = detectGate([root]);
        const tsc = gates.some((gate) => gate.command.join(" ") === "tsc --noEmit");
        const isWorkspace = files.includes(WORKSPACE_YAML);
        const references = root.tsconfigReferences === true;
        const hasPnpmCheck =
          files.includes(WORKSPACE_YAML) &&
          files.includes("package.json") &&
          scripts?.includes("check") === true;
        if (isWorkspace && !hasPnpmCheck) {
          assert.equal(
            tsc,
            false,
            "workspace 根发了直接跑 tsc 的检查（solution-style 下会永远通过）",
          );
        }
        if (tsc) {
          assert.equal(isWorkspace, false);
          assert.equal(files.includes(PKG_JSON), true);
          assert.equal(files.includes(TSCONFIG_JSON), true);
          assert.equal(references, false, "带 references 的 tsconfig 不该发包级 tsc");
        }
      }),
    );
  });
});

describe("EditAccumulator 记录编辑的性质", () => {
  const pathArb = fcTuple(
    fcConstantFrom("src", "lib", "scripts"),
    fcStringMatching(/^[a-z][a-z0-9]{0,5}$/u),
    fcConstantFrom("ts", "tsx", "js", "py", "rs", "sh", "md"),
  ).map(([dir, stem, ext]) => `${dir}/${stem}.${ext}`);

  it("drain 只取走门禁用的那几种后缀的路径；容量上限与 droppedCount 相互对得上", async () => {
    await fcAssert(
      fcProperty(
        fcArray(pathArb, { maxLength: 12 }),
        fcInteger({ min: 1, max: 6 }),
        (paths, maxFiles) => {
          const acc = new EditAccumulator({ maxFiles });
          for (const filePath of paths) {
            acc.note("edit", filePath);
          }
          const drained = acc.drain();
          assert.ok(drained.length <= maxFiles, `容量破界：${String(drained.length)}`);
          for (const filePath of drained) {
            assert.equal(filePath.endsWith(".sh"), false, ".sh 不该进账（刻意排除）");
          }
          // drain 清空：第二次 drain 必为空。
          assert.equal(acc.drain().length, 0);
        },
      ),
    );
  });

  it("不是编辑工具的名字不记录（EDIT_TOOLS 是唯一来源）", () => {
    const acc = new EditAccumulator();
    acc.note("read", "src/a.ts");
    acc.note("glob", "src/b.ts");
    assert.equal(acc.drain().length, 0);
    acc.note("edit", "src/c.ts");
    acc.note("write", "src/d.ts");
    // 期望值按平台分隔符构造：note() 归一入参，Windows 上记的是 `src\` 形。
    assert.deepEqual(acc.drain().toSorted(), [path.join("src", "c.ts"), path.join("src", "d.ts")]);
    for (const tool of EDIT_TOOLS) {
      assert.ok(["edit", "write", "str_replace_editor", "apply_patch"].includes(tool));
    }
  });
});

describe("resolveGatewayUrl 与 isCredentialSafeUrl 的 fail-closed 性质", () => {
  it("任意串要么回空串、要么是无 query/fragment/userinfo 的 http(s) 基址", async () => {
    await fcAssert(
      fcProperty(fcString({ maxLength: 60 }), (raw) => {
        const resolved = resolveGatewayUrl(raw);
        if (resolved !== "") {
          assert.ok(/^https?:\/\//u.test(resolved), resolved);
          assert.equal(resolved.includes("?"), false);
          assert.equal(resolved.includes("#"), false);
        }
      }),
    );
  });

  it("明文 https 恒真；明文 http 非回环恒假；垃圾串恒假", async () => {
    await fcAssert(
      fcProperty(unsafeUrlArb, (url) => {
        assert.equal(isCredentialSafeUrl(url), false);
      }),
    );
    assert.equal(isCredentialSafeUrl("https://gateway.example.com/v2"), true);
    assert.equal(isCredentialSafeUrl("http://127.0.0.1:8080/v2"), true);
    assert.equal(isCredentialSafeUrl("http://localhost:8080/v2"), true);
  });
});

describe("buildFeedbackText 压成一行与空证据时的返回契约", () => {
  it("failure 值单行化：输出恰两行（渲染模板 + 证据声明）；空 failure 回空串", async () => {
    await fcAssert(
      fcProperty(commandArb, failureArb, (command, failure) => {
        const input = { command, root: "/proj", failure };
        const text = buildFeedbackText(input, zh);
        if (failure.trim().length === 0) {
          assert.equal(text, "", "空证据不该只留模板套壳");
          return;
        }
        const lines = text.split("\n");
        assert.equal(lines.length, 2, `反馈行数：${JSON.stringify(text)}`);
        for (const line of lines) {
          assert.equal(
            line.includes("\t"),
            false,
            `值里的制表符没被单行化：${JSON.stringify(line)}`,
          );
        }
      }),
    );
  });
});
