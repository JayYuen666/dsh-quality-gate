# Security Policy / 安全策略

## Supported versions / 受支持的版本

Only the latest published version on npm receives security fixes; the host support window (`engines.dsh`) rolls with it. / 只有 npm 上的最新发布版会收到安全修复；`engines.dsh` 声明的宿主支持窗口随它滚动。

## Reporting a vulnerability / 报告漏洞

Please report security issues privately through GitHub's private vulnerability reporting for this repository (<https://github.com/JayYuen666/dsh-quality-gate/security/advisories/new>) — do **not** open a public issue with exploit details. / 安全问题请通过本仓库的 GitHub 私密漏洞上报提交（勿带利用细节开公开 issue）。

Include: the dsh host version, the gate that mis-fired (or failed to fire), and a minimal reproduction. / 请附上：dsh 宿主版本、误判（或漏判）的那道门，以及最小复现。

## Scope / 范围

- Gate bypasses: any payload that passes a gate the quality contract says it must fail — including path shapes (Windows `ComSpec /c` quoting class), encoding tricks, or stale-state confusion.
- Command construction: any place review or pack content can become argument syntax in a spawned process.
- The settings card's write path and the Typert Remote namespace (`qualityGate`).

## What is out of scope / 不在范围内

- Host-side approval and guard pipelines (`tools/pre-execute` waterfalls) beyond this plugin's registered gates — report those upstream.
- Deployments that disable gates in composition config; that is the deployment's statement.

## Hardening notes / 加固说明

Gates are fail-closed by design: an unreadable or missing input must produce a named error, never a pass. A reproduction where missing input yields a green result is a high-priority report. / 各门禁按 fail-closed 设计：读不到或缺失的输入必须产出点名错误，绝不能判绿。缺失输入却拿到绿灯的复现属高优先级报告。
