<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/JayYuen666/dsh-quality-gate@main/icon.svg" width="96" height="96" alt="dsh-quality-gate logo" />
</p>

<h1 align="center">dsh-quality-gate</h1>

<p align="center"><em>回合结束时自动跑项目自己声明的检查；没跑成的检查，绝不会被记成通过。</em></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jayyuen66/dsh-quality-gate"><img src="https://img.shields.io/npm/v/@jayyuen66/dsh-quality-gate?style=flat-square&logo=npm&logoColor=white" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@jayyuen66/dsh-quality-gate"><img src="https://img.shields.io/npm/d18m/@jayyuen66/dsh-quality-gate?style=flat-square" alt="npm downloads (total)" /></a>
  <a href="https://github.com/JayYuen666/dsh-quality-gate/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/JayYuen666/dsh-quality-gate/ci.yml?branch=main&style=flat-square&label=ci" alt="ci" /></a>
  <img src="https://img.shields.io/badge/license-MIT-4c1?style=flat-square" alt="MIT" />
  <img src="https://img.shields.io/badge/node-%5E24.22.3%7C%7C%3E%3D26.13.1-4c1?style=flat-square&logo=nodedotjs&logoColor=white" alt="node" />
  <img src="https://img.shields.io/badge/dsh-%5E0.2.3--alpha.3-658EFF?style=flat-square" alt="dsh" />
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" alt="powered by dsh" /></a>
</p>

<p align="center">
  <img src="https://skillicons.dev/icons?i=typescript,nodejs,react,vitest,githubactions" alt="tech stack" />
</p>

<p align="center">
  <a href="https://github.com/JayYuen666"><img src="https://img.shields.io/badge/GitHub-JayYuen666-181717?style=flat-square&logo=github&logoColor=white" alt="GitHub" /></a>
  <a href="mailto:cqwkkj@gmail.com"><img src="https://img.shields.io/badge/Email-cqwkkj@gmail.com-EA4335?style=flat-square&logo=gmail&logoColor=white" alt="Email" /></a>
  <a href="https://twitter.com/JayYuen666"><img src="https://img.shields.io/badge/Twitter-X%2FJayYuen666-000000?style=flat-square&logo=x&logoColor=white" alt="Twitter/X" /></a>
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-658EFF?style=flat-square" alt="English" /></a>
</p>

**一个 [dsh](https://github.com/deepseek-ai/deepseek-harness) 插件：回合结束时的质量门禁——本轮改过代码/配置文件，就在回合结束前跑该项目自己声明的检查；未通过经 `agent.followup` 注入修复指令、开新回合接着修，配额与总预算封顶。**

## <img src="https://api.iconify.design/lucide/file-text.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 目录

- [ 目录](#-目录)
- [ 它做什么](#-它做什么)
- [ 安装](#-安装)
  - [ shared 的版本下限](#-shared-的版本下限)
- [ 确认它在正常工作](#-确认它在正常工作)
- [ 它不提供什么](#-它不提供什么)
- [ 在 dsh 里启用](#-在-dsh-里启用)
- [ 跑哪些门禁：声明优先，其次九种语言族加 Bazel](#-跑哪些门禁声明优先其次九种语言族加-bazel)
- [ 设置项](#-设置项)
- [ 对外接口](#-对外接口)
- [ 数据与隐私](#-数据与隐私)
- [ 已知边界](#-已知边界)
- [ 常见问题](#-常见问题)
- [ 开发](#-开发)
- [ 反馈](#反馈)
- [ 许可](#-许可)

## <img src="https://api.iconify.design/lucide/shield.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 它做什么

- **回合结束时核验，不拦过程。** 判定挂在宿主事件 `agent/turn-stopping`：读本会话**成功的**编辑（具名子代理空闲时其台账按游标并入本回合；仍有队友在执行则推迟本轮）→ 每个文件向上找最近清单根 → 探测门禁 → 执行。失败经 `agent.followup` 注入修复指令；宿主在 turn-stopping 之后仍会检查收件箱，于是开新回合接着修。`workspace-write` 下门禁根若在会话活动工作目录之上，会为这一批临时登记该根的写权限，批次结束即释放。
- **一次检查只有三种结论**：`pass`（真的跑完且 exit 0）、`code-failure`（跑了且报代码错）、`not-run`（没跑成）。一条没真正跑完的检查绝不会被记成通过；"没跑成"和"代码错"也绝不混在一起说——前者注入的是"请手动确认"，不写记忆、也不以 `gate-failure` 报给教训总线。
- **项目声明优先，保守探测兜底。** 根上声明了自己的检查（`check` 脚本、`pnpmScripts` 里点名且真存在的脚本、Makefile 的 `check`/`test` 目标）时只跑那一条；没有声明才由内置探测按语言标记决定命令，同一个根可以有多条，但没有语言自己的配置标记就不发命令。漏一次检查比编一条每次都失败的命令更便宜（判据见「跑哪些门禁」）。
- **防止无限循环。** 修复注入按会话跨回合计次数，用完就注入一次用户可见的放行说明并停止自动修复；所有检查的总时长有上限，超时按"未执行"注入说明，静默放行是不会发生的。
- **它不改代码、不拦截危险命令（那是 danger-guard 的职责）、不写任何文件。**

## <img src="https://api.iconify.design/lucide/package.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 安装

```sh
dsh plugin --profile web add @jayyuen66/dsh-quality-gate
```

卸载：`dsh plugin --profile web remove @jayyuen66/dsh-quality-gate`。包在公共 npm 上，安装不需要凭据，也不需要配作用域源。

- **要求 Node.js `^24.22.3 || >=26.13.1`。** 这条范围与宿主自己声明的一致（Node 25 不在其中）；产物按这一档构建，并使用 `AbortSignal.any` 这类较新的运行时能力。
- **要求宿主 `dsh` 在 `0.2.3-alpha.3` 这条宿主线上。** 宿主读取的版本要求是 `engines.dsh`（`^0.2.3-alpha.3`），兼容性**只由它决定**；预发布版本参与范围比较，`0.3.0` 及以后要走明确承担风险的授权命令 `dsh plugin --profile <p> allow-version <pkg>@<ver> --dsh-version <exact> --accept-risk`。支持窗口是滚动的：本包在发布时把窗口内的每个已发布宿主版本逐版取证，窗口滚动后重新取证，不把这一句里的版本号当长期承诺。
- **运行时依赖 `@jayyuen66/dsh-plugin-shared` 必须在同一 registry 上且不低于 `0.3.3`**（单实例锁、占位符插值、卡片样式注入与带 guard 的越界保存门禁都从它导入，工具失败身份另读 `ToolResultRecord.error`），否则整组 404 或装载时报 `does not provide an export named ...`。
- **`typescript` 是真实的 `dependencies`**：`tsc` 这条门禁的兜底入口——工程自己装的那份优先，其次随包安装的这份，运行时不联网，从不走 `npx` 的自动下载。
- **`zod` 也是真实的 `dependencies`**：编辑台账的投影状态和设置卡的值、草稿都用它校验形状；版本走伞根 catalog。client 产物按宿主的 `PLATFORM_MODULES` 保持 `require("zod")` 外部化。
- **`@deepseek-ai/schemastery` 由宿主解析、不由本包安装**：只有宿主 fork 的那一枚能把 `.volatile()` 字段解析成活的引用，换成公共的 schemastery 就变成改设置要重启才生效。`@deepseek-ai/dsh-credentials` 的两个校验函数是值导入，`@deepseek-ai/dsh-typert-protocol` 则提供 Remote 的 Service 基类，因此两者都落在 `peerDependencies`——`dependencies` 里不放任何 `@deepseek-ai/*` 是发布契约（`test/publish-manifest.test.ts` 固定这一点：写在 `dependencies` 里的宿主包会在使用者自己的 profile 里再装一份，和正在运行的宿主并存）。
- 本地目录形态安装需 pnpm ≥ 12.3.0（12.0.0 的本地目录 `add` 有已知缺陷）。

### <img src="https://api.iconify.design/lucide/arrow-down-to-line.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> shared 的版本下限

如果你的 profile 用 pnpm `overrides` 把 `@jayyuen66/dsh-plugin-shared` 钉在某个版本，那个钉住的值必须不低于本包声明的那一版。钉得更低会装到一份缺少运行期所导入名字的产物，宿主启动时报 `N entries did not activate` 和 `does not provide an export named ...`——包装得上、永远不生效，而各仓的单仓 CI 看不见这一类问题。

bundle 顺序也会决定这件事：alpha.3 起，多个 bundle 插入同名 `dsh-plugin-shared` 行时，由 `dsh.profile.bundles` 里最靠前且声明该依赖的 bundle 决定加载哪份。请让最终拿到的那份不低于本包声明的版本；混装新旧插件时先统一升级。

## <img src="https://api.iconify.design/lucide/circle-check.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 确认它在正常工作

1. **层已经进栈。** `dsh --profile web --dump-config` 末尾出现 `# == @jayyuen66/dsh-quality-gate` 和 `- id: quality-gate`。
   - 那条命令是唯一被接受的"进了层栈"信号，而且它**不是只读命令**——它会重写该 profile 的根装配文件。层行要从 stdout 读，**并且**单独检查 stderr：没匹配上的 patch 目标只出现在 stderr，只看退出码证明不了任何事。两种写法都要认：`# == <层>` 和 `# == <层>, patched by <路径>`。
2. **卡片渲染出来。** 设置页的插件列表出现条目 `quality-gate`（中文界面标题为「回合收口质量门禁」，与 `locale/zh.json` 的 `meta.title` 同源）；改一个值，"保存"由 disabled 转 enabled，点保存后写入生效。
3. **门禁真的会跑。** 在它认得的工程里（例如根目录同时有 `package.json` 和 `tsconfig.json` 的 TS 项目）让 agent 改一个代码文件再结束回合：门禁命令会在该根执行；命令失败时模型收到 `[quality-gate]` 开头的修复指令，回合继续而不是直接结束。宿主日志里同一开头的行带着命令与项目根。如果毫无变化，读法是**层没装**，不是规则太松。
4. **"未能执行"怎么读。** 环境类失败（沙箱拒绝、工具装不上、时间预算不够）注入的是"请手动确认"的说明，而不是修复指令——这不是代码错误的证据，别照着它改代码。

## <img src="https://api.iconify.design/lucide/circle-slash.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 它不提供什么

找之前先知道这几件事：

- **它不注册任何模型工具。** 整套实现就是一个 `agent/turn-stopping` 事件监听；没有 `gate_status` 这类可以调用的工具。
- **它没有自有 HTTP 路由。** 设置卡直接用官方 `configForms` 表单、经宿主通道写设置。唯一的 Remote 命名空间 `qualityGate` 负责读结果（`latest`、`state`）与给空闲会话手动跑一次门禁（`run`），不经它改设置。会话右键菜单里有这一项；装了 forge 面板时，结果里的行列诊断（tsc/go/cargo/ruff/rubocop/javac/dotnet/clang/PHP/eslint）会以行注解画在 diff 上。
- **它不加 CLI 子命令。**
- **它不写文件、不遥测**；唯一的出站请求是设置里明确开启的记忆网关（见「数据与隐私」）。
- 它**可选**使用的东西：`lessonLoop` 总线（教训上报）、`credentials`（密钥解析）、`sandboxPolicy`（按会话解析策略）、`sessionQuery`（读事件）、`shell`（执行命令）。都用可选的 `ctx.get` 读——缺哪个只让对应的能力没有，插件照常装载。

## <img src="https://api.iconify.design/lucide/plug.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 在 dsh 里启用

- 组合包形态：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，里面有一条 `- id: dsh-plugin-shared` 供应行（必须保持开启；停用后卡片会失去 shared 组件供应），再加一条 `- id: quality-gate`、`name` 为裸包名（宿主只对裸包名条目扫 `dsh.client`）；`dsh plugin --profile web add/remove` 维护这些行。卡片组件来自 shared 的客户端行，以 `@jayyuen66/dsh-plugin-shared/client` 外置（`dsh.client.external` 同步声明这一条，供宿主把供应行排进启动图）；宿主模块表提供 `react`、`zod` 与这条 shared 供应。
- Host 侧唯一必需的依赖是 `settings`（`default.inject = ["settings"]`）；取值的优先级是：设置卡里的运行时值 > 注册行的 `config:` > schema 里的内置默认。
- Client 半（`dsh.client.platform = web`、`immediately: true`）往插件管理页的 `plugins.bundle.config` 槽注入一张卡。两枚标识刻意不同源：槽位 key 是 **bundle 包名** `@jayyuen66/dsh-quality-gate`，设置命名空间与 `configForms.get()` 用的是**裸条目 id** `quality-gate`——写混了卡片哪都不渲染。
- 卡片的保存明确分两步：改动先留在本地暂存（状态条提示），点"保存"才逐键**串行**写入并检查返回的 `Promise<boolean>` 受理标记——第一个 `false` 就停手、显示 `saveRejected` 并保留还没写入的改动；写入 reject 显示 `saveFailed`。保存期间输入框还能编辑，这期间产生的新改动留在待保存内容里，不会被这一次保存顺带抹掉；"撤销"丢弃暂存。清空一个输入框 = unset，恢复该字段的 schema 默认值。
- 有两个部署用的值卡上没有对应的行，只能写在注册行的 `config:` 上、改值要重启才生效：`maxRootDepth`（向上找项目根的层数）和 `gateStdoutMaxBytes`（证据捕获上限），默认值见设置表。

## <img src="https://api.iconify.design/lucide/terminal.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 跑哪些门禁：声明优先，其次九种语言族加 Bazel

`GateCommand` 仍是 `lib/gate-detect.ts` 里的字面量联合：能进入执行的只有表里列出的命令，设置无法注入任意 shell 字符串。探测分两层：

1. **项目声明（优先）。** 根 `package.json` 声明了 `check` 脚本 → `pnpm check`；`pnpmScripts` 里点名且脚本真的存在、名字形状安全 → `pnpm run <名字>`；根 Makefile 有 `check` 目标 → `make check`；根 Rakefile 声明了 `check` 任务 → `rake check`。每个根最多一条声明命令，命中后不再叠加该根的内置探测。`test` 目标**不算**声明：它作为测试门禁追加，内置的 lint/format 探测照旧跑（只写了 `test` 的 Makefile 不该把内置门禁藏掉）。
2. **内置探测（兜底）。** 只在根上没有任何声明时启用。同一个根可以产出多条（例如同时有 `package.json` 与 `Cargo.toml` 的仓）；按 `root + command` 去重后由宿主串行执行、共用总预算。

只有 `ROOT_MARKERS`（`lib/project-manifests.ts`）里的清单级名字会让向上探测停在这一层；下表里的工具/配置文件只在根已经找到之后才被读取。单独一份 `.clang-format`、`checkstyle.xml`、`.rubocop.yml` 或 `settings.gradle` 不会让目录变成门禁根。

| 语言 | 根上读取的标记/文件 | 内置命令 | 保守条件 |
| --- | --- | --- | --- |
| JavaScript / TypeScript | `package.json` | `oxlint .` 或 `eslint --format unix .`；`biome check .`、`oxfmt --check .` 或 `prettier --check .`；`vitest run`、`jest --ci`、`tsc --noEmit` | lint/格式化/测试只认自己的配置；oxlint 优先于 eslint，biome/oxfmt 优先于 prettier，避免重复跑；`tsc` 只给**非 workspace** 根，且 `tsconfig.json` 没有非空 `references` |
| Rust | `Cargo.toml` | `cargo check`、`cargo clippy --all-targets -- -D warnings`、`cargo fmt --all -- --check`、`cargo test --no-run` | clippy 只在有 `clippy.toml`/`.clippy.toml` 时；fmt 只在有 `rustfmt.toml`/`.rustfmt.toml` 时 |
| Go | `go.mod` | `go vet ./...`、`golangci-lint run`、`staticcheck ./...`、`go test ./...` | vet/test 总是给；golangci-lint 只在有 `.golangci.*` 配置时；staticcheck 只在有 `staticcheck.conf` 时 |
| Python | `pyproject.toml`、`ruff.toml`、`.ruff.toml`、`pytest.ini`、`tox.ini`、`setup.cfg`、`mypy.ini`、`.mypy.ini`、`pyrightconfig.json`、`.flake8`、`.pylintrc` | `ruff check .`、`ruff format --check .`、`black --check .`、`flake8`、`pyright`、`pylint .`、`pytest -q`、`mypy .` | `ruff check` 只在 `ruff.toml`/`.ruff.toml`/`[tool.ruff]` 时；`ruff format --check .` 只在显式声明 `[tool.ruff.format]`/`[format]` 时追加（声明了 `[tool.black]` 时不叠加）；black 只在 `[tool.black]` 时；flake8 只在 `.flake8` 或真实 `[flake8]` 段时；pyright 只在 `pyrightconfig.json`/`[tool.pyright]` 时；pylint 只在 `.pylintrc`/`[tool.pylint.*]` 时；pytest 只在 `pytest.ini`、真实 `[pytest]`/`[tool.pytest.ini_options]` 段时——`tests/`/`test/` 目录不是入口判据，空套件会让 `pytest -q` 退 5；mypy 只在 `mypy.ini`/`.mypy.ini`/`[tool.mypy]` 时 |
| Ruby | `Gemfile`、`.rubocop.yml`、`.rspec`、`.standard.yml`、`Rakefile` | `rubocop`、`rspec`、`standardrb`、`rake check`/`rake test` | rubocop 只认 `.rubocop.yml`（声明了 `.standard.yml`/`.standard.yaml` 时不再叠加——standardrb 是 rubocop 的封装，取而代之）；rspec 只认 `.rspec`；standardrb 只认 `.standard.yml`/`.standard.yaml`；`Rakefile` 里声明的 `check` 任务属于项目门禁并优先于内置探测；`test` 任务作为测试门禁追加，rubocop/rspec/standardrb 仍会跑 |
| Java / Kotlin | `pom.xml`、`build.gradle[.kts]`、`settings.gradle[.kts]`、`checkstyle.xml`、`config/checkstyle/checkstyle.xml`、`detekt.yml[.yaml]`、`config/detekt/detekt.yml[.yaml]` | `pom.xml` 声明 checkstyle/spotbugs/PMD 时 `mvn -q verify` 或 `./mvnw -q verify`，否则 `mvn -q test` / `./mvnw -q test`；`gradle check`、`./gradlew check` 或 `gradlew.bat check`；`checkstyle -c <文件> src/main/java`；`detekt --config <文件>`；`ktlint` | 有 wrapper 时 wrapper 优先；Maven `verify` 只在 POM 里真有那几种质量插件时启用；独立 Checkstyle 只在没有 Maven/Gradle 且有 `src/main/java` 源目录时跑；detekt 只认自己的配置；ktlint 只在有 `.editorconfig` 和 `src/main/kotlin` 源目录时跑 |
| C / C++ | `CMakeLists.txt`、`Makefile`、`.clang-format` | `cmake --build build`、`ctest --test-dir build --output-on-failure`；`run-clang-tidy -p build` 与 `cppcheck --project=build/compile_commands.json --error-exitcode=1`（静态分析，只在 `build/compile_commands.json` 存在且工具有自己的 `.clang-tidy` / `.cppcheck` 配置时）；`make format-check` / `make check-format` / `make clang-format-check`；`make check`（覆盖内置探测）或 `make test`（作为测试门禁追加） | CMake 只在 `build/CMakeCache.txt` 或 `build/CTestTestfile.cmake` 存在时；clang-format 目标只在 `.clang-format` 与该目标都显式声明时跑；Makefile 目标从实际目标表读取 |
| Bazel | `MODULE.bazel`、`WORKSPACE`、`WORKSPACE.bazel` | `bazel test //...` | 只在根上有这三个文件之一时跑；它可能是整仓重构建，仍受 `gateBudgetMs` 限制 |
| C# | `*.sln`、`*.csproj`、`*.fsproj`、`*.vbproj` | `dotnet format --verify-no-changes --nologo`、`dotnet test --nologo`、`dotnet build --nologo` | format 只在有 solution 或单工程且有 `.editorconfig` 时；只有工程名看起来像测试工程才 test；有 solution 或恰好一个工程文件才 build；多工程且无 solution 不发命令 |
| PHP | `composer.json`、`phpunit.xml[.dist]`、`phpstan.neon[.dist]`、`psalm.xml[.dist]`、`.php-cs-fixer.php` | `composer run-script test`、`composer validate --no-check-publish`、`php-cs-fixer fix --dry-run --diff`、`phpstan analyse`、`psalm`、`phpunit` | composer test 脚本只在声明时跑；php-cs-fixer/phpstan/psalm 只认自己的配置；有本地 PHPUnit 可执行文件时优先用它 |

- **可选的供应链扫描（`securityAudit: true`，默认关）。** 这一层不跟着项目声明的 `check` 被压掉（声明通常只覆盖 lint 与测试，不附带依赖漏洞扫描，所以即使有声明也会跑），也不参与根选择（只有锁文件不会让一个根算“有门禁”）。根上出现下列「锁文件旁还有对应清单」的组合时各追加一条命令：`package.json` 旁的 `package-lock.json` / `npm-shrinkwrap.json` → `npm audit --audit-level=high --omit=dev`；`package.json` 旁的 `pnpm-lock.yaml` → `pnpm audit --audit-level=high --prod`；`Cargo.toml` 旁的 `Cargo.lock` → `cargo audit`；`go.mod` → `govulncheck ./...`；`requirements.txt` → `pip-audit -r requirements.txt`；`Gemfile.lock` → `bundler-audit check --update`；`composer.lock` → `composer audit`。这些命令要联网、要工具已安装；shell 层命令缺失（127）或 `cargo audit` / `composer audit` 子命令不存在时按 `not-run` 归因，本包不会自动安装。开关在「门禁」设置卡上；除非明确要把这些网络调用算进门禁预算，否则保持关闭。
- **不自动安装、不猜。** 工具缺失、依赖树从未安装、exit 126/127 且点名工具时一律报 `not-run`，不报代码失败；本包不会替你执行 `npm install`、`composer install`、`go mod download`、`dotnet restore` 之类。
- **项目自己的检查仍是权威。** 一条聚合脚本（`pnpm check`、Makefile 的 `check`）可以按项目自己的顺序跑类型检查、lint、测试、格式与安全扫描；它会压掉内置语言探测。唯一不被它压掉的是显式打开的 `securityAudit`——普通的 `check` 脚本并不隐含依赖漏洞扫描。
- **`tsc` 只是逻辑名**：入口在运行时确定——工程自己装的 `typescript` 优先，其次随包安装的那份，最后才是 PATH 上的 `tsc`；绝不走 `npx` 的自动下载。
- **项目根探测**：从编辑过的文件向上最多找 `maxRootDepth`（默认 10）层，取最近的标记根；子包**自己就是** workspace 根、也能给出自己的门禁时就地执行；否则 monorepo 子包升到 `pnpm-workspace.yaml` 所在的工作区根——但只有在那一层**确实能给出门禁**时才升，外层没有门禁的 workspace 不能顶掉子包自己的检查。供应链扫描只在选定根之后追加；锁文件不是这一步的门禁候选。
- **时间与并发**：`gateBudgetMs` 是共享池。同一个根的多条门禁按顺序消耗它；当前这条先拿「剩余预算 − 后面每条各留的 5s 保底」，剩余不足 5s 时按"未执行"注入。门禁一条接一条跑，一次只注入一个失败。一个根上内置门禁很多时，优先用项目级聚合脚本。
- **证据上限**：每条流在内存里留 64 KiB（截断时保留尾部，第一条错误通常才是原因）；被截断时从落盘文件限量读回 4 KiB 开头；单个会话最多记录 500 个编辑文件，超出按插入顺序淘汰并 warn。
- **诊断**：门禁输出按命令分派解析（tsc、go、cargo、ruff、rubocop、javac/Maven、dotnet、clang/gcc、PHP、eslint），解析出的 `path:line` 供 forge diff 行注解使用；认不出的输出形状不产生注解，也不改变 pass/fail 结论。
- **覆盖面边界**：内置矩阵覆盖上述九种语言族的 lint/style、格式化、类型检查、编译与测试，另加 Bazel 的 `test //...`；`securityAudit` 额外补上面对应锁文件的依赖漏洞扫描。覆盖率阈值仍然不猜：写死在插件里的百分比几乎对每个项目都是错的，需要覆盖率时交给项目声明的 `check` 脚本或聚合脚本。

## <img src="https://api.iconify.design/lucide/sliders-horizontal.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 设置项

设置位于插件详情页的 **quality-gate** 卡片。六个控件带有宿主语言的内联提示——`maxInjectsPerTurn`、`gateBudgetMs`、`pnpmScripts`、`securityAudit`、`memoryGatewayUrl` 与 `memoryGatewayKeyRef`——默认值、允许范围和字段级影响以卡片为准，不再在这里维护第二份容易漂移的表。

两个分组开关只有标签，没有内联提示。`enabled` 默认开启；关掉后，所有回合结束检查都停止，手动运行也会拒绝启动。`memoryFeedback` 默认关闭；开启后，代码类失败证据会持久化到所配置网关的 L0 会话层。它不控制修复注入或教训总线上报，`not-run` 也绝不写记忆。投递需要可用的地址与凭据引用；传输和隐私限制见「数据与隐私」。

命名空间 `quality-gate` 就是设置条目 id，卡片值会在下一回合重新读取。项目声明的 `check` 仍优先于内置探测。`securityAudit` 是独立的可选层：即使声明了 `check` 也会运行，需要联网与已安装的扫描工具，且绝不自动安装。

修复注入按会话跨回合计数，只有全部门禁通过后才重置。一个回合的所有检查共享 `gateBudgetMs`；超时属于 `not-run`，绝不静默放行。部署值 `maxRootDepth` 与 `gateStdoutMaxBytes` 没有卡片控件，写在注册行的 `config:` 块中后需要重启才生效。

## <img src="https://api.iconify.design/lucide/network.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 对外接口

- **没有 HTTP 接口**：本包不注册任何路由或端点，也没有供外部调用的接口。
- **卡片读取面**：官方 Typert Remote 命名空间 `qualityGate`（`src/remote.ts` 的 `QUALITY_GATE_NAMESPACE`）向本包侧栏提供 `latest()`、`run({sessionId})`、`state({sessionId})`，经宿主 `/api` 网关；它不是本包路由，也不是对外公共 API。
- **对宿主**：settings 命名空间 `quality-gate` 是隐式注册的（命名空间 = 条目 id，可编辑字段由 `Config` 上标了 `.volatile()` 的项决定，不再有 `settings.register`）；schema 和注册行的 `config` 共用同一份 `Config`。页面策略声明为 `auto: false`——本包自带卡片，别让宿主再生成一份自动表单。
- **注入的 followup**：`role: "user"`、`source: { kind: "plugin:quality-gate" }`、id 是 `quality-gate-` 开头加一个 UUID。
- **注入给模型的文案只有四类**，统一带 `[quality-gate]` 开头与命令、项目根的上下文：修复指令；门禁"未能执行"的说明；时间预算不够而未执行的清单（追加在那条说明里）；次数用完之后的放行说明。
- **日志**走宿主的具名 logger（`info` / `warn` / `error` 三个方法），那个服务不存在时才用 `console`。
- **语言**：host 侧的文案跟随官方 settings 的 `locale` 偏好，没注册时用中文，改语言下一回合生效；卡片文案走官方 client locale，切换语言由宿主重新渲染，不用重新加载页面。
- **对总线**（装了 lesson-loop 时）：`report({ source: "quality-gate", category: "gate-failure" | "gate-not-run", cwd, sessionId, turn, signature: 命令串, detail: 全文证据, evidence: { root, command, kind } })`。总线不存在时报告直接丢弃，门禁照常运行；`memoryFeedback` 开关不影响总线上报。
- **可选的对外发送**：向 `memoryGatewayUrl` 发 `POST /v2/conversation/add`，超时上限 5 秒。请求头带 Bearer 令牌和 `x-tdai-service-id`（环境变量 `TDAI_SERVICE_ID` 可以覆盖，默认 `default`）；body 是 `session_id: "dsh-agent"` 加一条 `assistant` 消息，`agent_id` 取会话 cwd 的尾目录名加 8 位 sha256 前缀（和 lesson-loop 的项目键用同一个生成函数）。

## <img src="https://api.iconify.design/lucide/lock.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 数据与隐私

| 项目 | 内容 |
| --- | --- |
| 默认不对外发送 | `memoryFeedback` 关闭加地址为空是两道保险，任何一个为空都不推送、也不去查凭据 |
| 发出去的内容 | 开启后只把命令、项目根和全文报错（折成一行、不截断）发往**你自己配置的**网关 |
| 地址与凭据安全 | 凭据只发 `https` 或回环地址（`127.0.0.0/8`、IPv6 回环、`localhost`）；其中 `localhost` 依赖本机的 hosts 和 DNS，是有意留下的例外——hosts 被指向远端时凭据就会发往远端。明文 `http` 的非回环地址按未配置拒绝并说明原因。地址解析不出合法的 `http(s)` URL 同样按未配置处理；带 userinfo 的地址一律拒绝 |
| 密钥 | 值由宿主凭据服务持有（`$DSH_HOME` 下的凭据文件），设置里只存引用名；引用名不符合 POSIX 变量名语法就按未配置处理 |
| 失败处理 | 推送失败只 warn、绝不阻断回合结束：配置缺失或地址不安全的说明，每次装载只说一次；HTTP 非 2xx、超时和发送异常则每次失败各记一条（这几种不该被去重掩盖） |
| 读文件 | 清单是否存在、根 `package.json` 的 scripts、`pyproject.toml` 的段头、被截断后写到磁盘上的文件的开头；不写任何文件、不遥测 |
| 内存 | 会话级的记录（编辑记录、注入次数、事件游标）都在进程内存里，插件卸载就清空 |

## <img src="https://api.iconify.design/lucide/triangle-alert.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 已知边界

- **内置矩阵是保守基线，不是完整的多语言质量平台。** 它按上面的根上标记覆盖九种语言族加 Bazel，只有显式打开 `securityAudit` 时才追加供应链扫描；它不会替你加覆盖率门槛或项目没声明的专门类型检查器；根上没有可识别标记就不发命令。工具链与标记对不上的工程，应自己声明 `check` 脚本、`pnpmScripts` 或 Makefile 目标。
- **只记成功的编辑**，而且只认 `edit` / `write` / `str_replace_editor` / `apply_patch` 的写入（`view` 是只读，不算）。多文件的 `apply_patch` 按每个操作的目标分别记录，move 的源和目的都算。结算身份为审批被拒或派发前取消的调用不记录（工具没执行，文件一定没变）；已派发后中止的调用保守记录（写可能已落盘，宁可多检查一次）。扩展名白名单之外的文件（md/txt/图片/`.sh`）不计。白名单覆盖上面九种语言及其清单/构建文件（`.go`、`.rb`、`.java`、`.kt`、`.c/.h/.cc/.cpp/.hpp`、`.cs`、`.php`、`.xml`、`.gradle`、`.sln`、`.csproj`、`.ini`、`.cfg`、`.mod`、`.sum`、`.neon`、`.jsonc`，以及 `Makefile`、`CMakeLists.txt`、`Gemfile`、`Rakefile`、`gradlew`、`mvnw`、`.rspec`、`.prettierrc`、`.flake8`、`.editorconfig`、`.oxlintrc`、`.oxfmtrc`、`.pylintrc` 这类文件名）。`.sh` 仍然排除：没有稳定的内置检查器能覆盖它，而它会把项目根解析到别处，跑出假失败。
- **同树的具名子代理会被纳入检查**：空闲/冷子代理的编辑台账经 `sessionQuery.observeSession` 并入父会话这一轮，失败文案会点名改过该根的子代理；有队友仍在执行回合时本轮**推迟**（工作树正被并发写），等队友完成开启的下一回合再检查。out-of-process 子代理（ACP / claude-code / codex）不发 dsh 事件、也不共享这棵工作树，仍在检查范围之外。
- **不抢话**：收件箱已经有待处理消息、回合信号已取消，或者插件已卸载时不注入。plan mode 不豁免——规划回合改了代码，回合结束时同样检查。
- **证据被截断且磁盘上没有那份文件时，第一条错误可能已经随截断丢掉了**；文案会如实说明证据不完整，不假装完整。
- **沙箱策略解析失败时一条都不执行**（按未执行注入），绝不退到部署级策略——那会让检查写到沙箱外面被拒绝，产出一条假的失败指令。
- **同一作用域只装配一份**：market 的热挂子树（`mkt-*`）与 profile 的 bundle 层会解析到同一份 `host.js`，第二份 `apply` 直接让路并在宿主日志里 warn 一行——门禁与台账不会跑两遍；在册那份卸载后，下一次装配重新抢到锁。

## <img src="https://api.iconify.design/lucide/circle-help.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 常见问题

| 问题 | 回答 |
| --- | --- |
| pnpm 工程为什么没跑 `pnpm check`？ | 根 `package.json` 必须声明非空的 `check` 脚本。workspace 根没声明 `check` 时不会发 `pnpm check`（solution-style tsconfig 下也不会退到 `tsc`）；此时可能落到别的项目声明或内置语言探测。刻意取舍：假失败比漏检查更贵 |
|门禁说"未能执行"，是代码错了吗？ | 不是。沙箱策略拒绝、runner 起不来、超时、取消、时间预算不够、任何 stderr 点出"命令不存在/不可执行"的 exit 126/127（包括脚本内部的）、有 lockfile 但没有 `node_modules` 的 pnpm 根（先安装依赖）、以及 tsc 的环境错误 `TS2688 / TS6305 / TS6306 / TS6307` 都属于这一类。注入的文案明确要求**不要为此修改代码**，并以 `gate-not-run` 单独报给总线。脚本内部缺命令是环境问题，不是"代码写坏了"的证据 |
| 会不会无限修下去？ | 次数用完之后注入一次用户可见的放行说明并停止自动修复，直到某一次全部干净通过才重新计数 |
| 想临时停掉？ | 在设置卡里关 `enabled`，或者 `dsh plugin --profile web remove @jayyuen66/dsh-quality-gate` |
| 覆盖哪些语言？ | JavaScript/TypeScript、Rust、Go、Python、Ruby、Java/Kotlin、C/C++、C#、PHP，各自只在有自己标记时探测。内置命令是保守基线，不是完整质量平台：项目自己声明的脚本仍是权威，供应链扫描通过 `securityAudit` 单独打开 |
| `tsc` 用哪个版本？ | 工程自己装的那份优先，其次是随包安装的 `typescript`，两份都没有才用 PATH 上的——从不通过 `npx` 下载 |
| 子代理改的代码呢？ | 子代理自己的回合不做门禁（避免同一个根跑两遍、把面向用户的注入发给子代理）；in-process 的具名子代理空闲后，其台账按游标并入父会话本轮统一核验，仍有队友在执行时本轮推迟；out-of-process 子代理不发 dsh 事件，天然不在检查范围内 |

## <img src="https://api.iconify.design/lucide/wrench.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 开发

```sh
pnpm install
pnpm run check   # typecheck（四个 tsconfig）→ lint → client 构建 → host 构建 → 测试（含覆盖率）→ tarball 核对 → 格式
```

- 覆盖率统计 `host.ts`、`lib/**`、`src/ui-messages.ts` 和 `src/remote.ts`，四项阈值 100%。字典是纯数据、`test/client-card.test.ts` 不用浏览器就能跑满它，算进统计范围才能让阈值真的管住它；`client-entry.ts` 不算进来——它的主要内容是界面渲染，需要 DOM 环境才能测，本包刻意不引 `react-dom` 和 `jsdom`，整个算进来会让阈值一直不通过。
- `test/publish-manifest.test.ts` 钉住发布形态：入口可解析、`@deepseek-ai/*` 不进 `dependencies`、产物内容里没有日期和本机路径，注释与文档也一起被它扫描。`test/dist-size.test.ts` 核对两个产物的体积上限；`check:pack` 对 `pnpm pack` 的真实 tarball 做核对。

## 反馈

欢迎提 issue 和 PR：[https://github.com/JayYuen666/dsh-quality-gate/issues](https://github.com/JayYuen666/dsh-quality-gate/issues)。

插件启动失败时，请附上 dsh 宿主版本、profile 安装形态和浏览器控制台原文。`missed the module table` 这一行尤其有用：它能直接说明 shared 客户端供应行有没有被物化。

## <img src="https://api.iconify.design/lucide/scale.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 许可

MIT。源码在 [github.com/JayYuen666/dsh-quality-gate](https://github.com/JayYuen666/dsh-quality-gate)。

机制上移植自 ECC（MIT，© Affaan Mustafa）——回合结束时跑项目自己的检查，以及编辑记录这两处机制。[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 记录上游来源、本包在它之上做了什么，以及运行期依赖的边界。
