import { definePackageOxfmtConfig } from "@jayyuen66/dsh-plugin-shared/config/oxfmt";

// 默认忽略 Markdown 与 jsonc。行尾由基线显式钉为 lf，与 .gitattributes 的
// `* text=auto eol=lf` 保持一致。
export default definePackageOxfmtConfig();
