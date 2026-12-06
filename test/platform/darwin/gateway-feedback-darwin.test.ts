// test/platform/darwin/gateway-feedback-darwin.test.ts —— macOS 软链归一的真实目录用例。
//
// 从 test/gateway-feedback.test.ts 拆出：只有在 mkdtemp 落点与真实路径不同（/var ↔ /private/var）
// 的 darwin 上才成立。平台条件只由 vitest.config.ts 的 test.exclude 表达。
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { deriveAgentId } from "../../../lib/gateway-target.ts";

describe("deriveAgentId：真实软链目录归一", () => {
  it("真实软链目录归一到真实路径同一桶（macOS /var ↔ /private/var）", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "qg-bucket-"));
    try {
      const real = await realpath(dir);
      assert.equal(deriveAgentId(`${dir}/`), deriveAgentId(real));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
