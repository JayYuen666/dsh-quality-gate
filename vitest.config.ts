import { definePackageConfig } from "@jayyuen66/dsh-plugin-shared/config/vitest.base";

/** 真实软链目录（/var 与 /private/var）的归一用例只在 darwin 上成立。 */
const DARWIN_REALPATH_SUITE = process.platform === "darwin";

// 公共部分（test.include / environment / testTimeout / provider / exclude / reporter /
// reportsDirectory / 覆盖率目标集与运行标记）只有一个来源，在 shared/config/vitest.base.ts；这里只留本包的差异。
export default definePackageConfig({
  // coverageInclude 只是强调项：shared 会把仓内全部非测试 TS 追加进目标集，coverage 门再按目标集
  // 逐文件要求四项 100%。src/client-entry.ts 同样在目标集里，由 happy-dom 客户端用例覆盖；
  // 没有手工排除的源文件。两份 README 的覆盖率小节与此同口径。
  coverageInclude: ["host.ts", "lib/**/*.ts", "src/ui-messages.ts", "src/remote.ts"],
  test: {
    setupFiles: ["test/setup-logs.ts"],
    // 平台条件只在配置层表达：非 darwin 上 mkdtemp 造不出「目录路径与真实路径不同」的软链前提，
    // 该目录整棵不收集，测试正文里不再有平台条件。
    ...(DARWIN_REALPATH_SUITE ? {} : { exclude: ["test/platform/darwin/**"] }),
  },
});
