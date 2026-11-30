// 卡片客户端用到的 API 必须是宿主运行时提供的那些：卡片在宿主页面里拿到的是平台冻结的 zod，
// 而单仓测试与构建用的是 catalog 的 zod——两者不是同一份产物，提供的 API 可能不同。
// 历史实测（宿主 0.2.2-alpha.2 冻结 4.4.3、catalog 4.6.7）：`.validate` 在宿主冻结的那份上
// 缺失，槽位挂载时抛 TypeError、设置表单静默消失，而当时的单仓测试全部通过。
// 这条静态门禁断言"产物不得调用宿主 zod 没有的方法"，和起真实宿主验收的那条回路各管一段。
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

/** 宿主冻结 zod 缺失、而 catalog zod 提供的 API 清单；冻结版本的现量以 harness 的
 *  node_modules 为准，不在这里写死。新增调用点前先到 harness 里核对冻结版本的真实导出。 */
const HOST_MISSING_ZOD_APIS = [".validate("] as const;

/** 卡片源码范围：client-entry 与它直接引用的 src 模块（不含测试）。 */
const CLIENT_SOURCES = ["src/client-entry.ts"] as const;

describe("客户端 zod API 面对宿主冻结版本的兼容门", () => {
  it("卡片源码不得调用宿主 zod 缺失的 API（真宿主实测的崩溃形状）", () => {
    for (const source of CLIENT_SOURCES) {
      const text = readFileSync(path.resolve(import.meta.dirname, "..", source), "utf8");
      for (const api of HOST_MISSING_ZOD_APIS) {
        assert.equal(
          text.includes(api),
          false,
          `${source} 调用了宿主冻结 zod 缺失的 ${api}：单仓测试绿、真宿主槽位崩`,
        );
      }
    }
  });

  it("构建产物同样不得含该调用点（构建回归的第二道锚）", () => {
    const text = readFileSync(path.resolve(import.meta.dirname, "..", "client.js"), "utf8");
    for (const api of HOST_MISSING_ZOD_APIS) {
      assert.equal(text.includes(api), false, `client.js 产物含 ${api}`);
    }
  });
});
