# 只读门控变体说明

本目录是 `03_插件审查/dsh-utf8-output-main`（上游 GitHub `main`，未改动）的**本地修改副本**：
只对 DSH 的受限 `read-only` 沙箱执行修复乱码，其他模式保持 DSH 内核原样解码。

## 为什么只在只读模式出问题

Windows 上 DSH 的 ACL 沙箱在 `read-only` 模式下拿不到临时目录写权限，PowerShell 的 AppLocker
探测文件创建失败，于是 **PowerShell 退化到 ConstrainedLanguage**（见
`@deepseek-ai/dsh-sandbox-windows-acl` README 的 Known Limitations）。

而 `dsh-pwsh-local` 给每条命令前置的 UTF-8 编码 preamble 是：

```powershell
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false);
```

ConstrainedLanguage 下 `::new()` 直接失败（实测：“无法创建类型。此语言模式仅支持核心类型。”），
preamble 没生效，输出退回系统 OEM 代码页（简体中文即 CP936/GBK）。DSH 的 `OutputCollector`
又按 UTF-8 解码，于是中文变成 `����`。`workspace-write` 走 FullLanguage，preamble 正常，所以看不到乱码。

## 改了什么

`lib/index.js`：

- 新增 `REPAIRED_SANDBOX_MODES = new Set(["read-only"])`；
- 新增 `sandboxModeOf(spec)`：从沙箱 runner 包装后的 argv 读模式，形状为
  `<node> <runner> --workspace <dir> --temp <dir> --mode <mode> [--write-sid … --temp-write-sid …] -- <argv…>`；
  只认 `--` 分隔符**之前**的 `--mode`，且必须同时有 `--workspace` 与 `--temp`；
- 新增 `shouldRepair(spec)`：仅当模式在 `REPAIRED_SANDBOX_MODES` 中才接管；
- `bridgedSpawn` 在 spawn 之后、补 collector 之前做判定，未命中就原样返回 handle。

行为矩阵：

| 执行 | argv 特征 | 本变体 |
| --- | --- | --- |
| `read-only`（沙箱） | `--mode read-only` | 修复 |
| `workspace-write`（沙箱） | `--mode workspace-write` | 不接管（保持乱码） |
| `danger-full-access` | 真实 argv，无 runner 包装 | 不接管 |
| 自定义 `runnerCommand` | bwrap 风格，无 `--mode` | 不接管（保守，不猜） |
| 非 Windows | — | no-op（与原版一致） |

测试：`test/mode-gate.test.mjs` 覆盖上述判定与伪造 argv（分隔符后的 `--mode`、缺 `--workspace`/`--temp`）。

## 使用

```powershell
dsh plugin --profile desktop add "C:\Software\DSH\DSH本地空白工作区\03_插件审查\dsh-utf8-output-readonly"
```

卸载：

```powershell
dsh plugin --profile desktop remove dsh-utf8-output
```

本地跑测试（沙箱禁止 spawn 时用进程内隔离）：

```powershell
node --test --test-isolation=none test/decode.test.mjs test/collector.test.mjs test/docs.test.mjs test/mode-gate.test.mjs
```

## 限制与取舍

- `workspace-write` / `danger-full-access` 下的 CP936 输出**不会**被修复；需要时把模式加进
  `REPAIRED_SANDBOX_MODES`。
- 判定依赖 runner argv 形状；将来 DSH 改包装方式会退化为“不接管”，不会误改输出。
- `test/integration.mjs` 是直接 spawn 真实子进程的 E2E，不经过沙箱 runner，在本变体里不会触发修复；
  要验证真实链路，请在 DSH 的只读会话里跑一条会失败的中文命令并看输出。
- 版本号未改（仍 0.3.0），因为这是本地副本，不是上游发布。
