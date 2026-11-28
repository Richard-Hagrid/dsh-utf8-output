# 本地变体说明（readonly-gate 分支）

本目录是上游 `main`（`b50ce82`）的本地修改副本。分支 `readonly-gate` 上有两个改动：
只读门控，以及读窗口边界的 carry 修复。代码改动全部在 `lib/index.js`，其余是测试与文档。

## 为什么只在只读模式出问题

Windows 上 DSH 的 ACL 沙箱在 `read-only` 下拿不到临时目录写权限，PowerShell 的 AppLocker
探测文件创建失败，于是**退化到 ConstrainedLanguage**（见
`@deepseek-ai/dsh-sandbox-windows-acl` README 的 Known Limitations）。

而 `dsh-pwsh-local` 给每条命令前置的 UTF-8 编码 preamble 是：

```powershell
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false);
```

ConstrainedLanguage 下 `::new()` 直接失败（实测：“无法创建类型。此语言模式仅支持核心类型。”），
preamble 没生效，输出退回系统 OEM 代码页（简体中文即 CP936/GBK）。DSH 的 `OutputCollector`
又按 UTF-8 解码，于是中文变成 `����` 或错字。`workspace-write` 走 FullLanguage，preamble 正常，
所以看不到乱码。

## 改动一：只读门控（`328e564`）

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
| `workspace-write`（沙箱） | `--mode workspace-write` | 不接管（preamble 正常，输出本就是 UTF-8） |
| `danger-full-access` | 真实 argv，无 runner 包装 | 不接管 |
| 自定义 `runnerCommand` | bwrap 风格，无 `--mode` | 不接管（保守，不猜） |
| 非 Windows | — | no-op（与原版一致） |

## 改动二：边界 carry（`c4e70c9`）

上游的判据是「整窗 GB18030 解码不含 `U+FFFD` 就算 GBK」。只要读片段末尾多出一个被切断的
首字节，整窗解码必然带一个 `U+FFFD`，于是整窗被判成「不是 GBK」，回退成 UTF-8 误解码 ——
一个字节毁掉整段（`测试中文` → `馐灾形哪`）。片段边界落在字符中间是随机事件，所以表现为
时好时坏。

修复分三处：

- `incompleteGbkTailLength(buf)`：按 GB18030 的两字节（lead 0x81–0xFE + trail 0x40–0xFE）
  与四字节（lead + digit + lead + digit）形状，判定末尾被截断的 1–3 字节；
- `decodeGbkWindow(buf, allowTail)`：解码失败时先证明尾部是否被截断，是则把这段留作 `carry`，
  能读的前缀照常返回；`decodeGbk(buf, headTruncated)` 再按「窗口头部是否被截断」决定优先级 ——
  头部被截断的窗口优先找整段可解的对齐（错位窗口会解成另一种合法 GBK），头部对齐的窗口不跳首字节；
- `decodeStreamChunk(buf, headTruncated)` 返回 `{ text, carry }`；`patchCollector` 把 `carry`
  拼到下一次读取前面，并在 `fromByte === 0`、窗口滑动、`finalize` 时清空，避免重复字节。
  UTF-8 尾部截断分支同样保留 `carry`。

契约保持不变：

- 纯 UTF-8 / ASCII 原样返回，零改动；
- 解码顺序仍是「严格 UTF-8 → 边缘损伤宽容 UTF-8 → GB18030/GBK → 原样」；
- `decodeStreamText` 仍是无状态包装，拿不到后续读取时把残片呈现为 `U+FFFD` ——
  单个 GBK 首字节不许静默消失，尾部残片不再是整段回退的触发器。

## 使用

```powershell
# 从 fork 分支安装（会顶替同名上游插件）
dsh plugin --profile desktop add "github:Richard-Hagrid/dsh-utf8-output#readonly-gate"

# 或装本地源码树
dsh plugin --profile desktop add "C:\Software\DSH\Original & Modified Plugins\dsh-utf8-output\fork"
```

卸载：

```powershell
dsh plugin --profile desktop remove dsh-utf8-output
```

## 限制与取舍

- `workspace-write` / `danger-full-access` 下不接管；若某天宿主策略让这两个模式也进
  ConstrainedLanguage，需要把它们加进 `REPAIRED_SANDBOX_MODES`。
- 判定依赖 runner argv 形状；上游若改包装方式会退化为「不接管」（全量乱码，而非间歇性错误）。
- **GBK 字节恰好是合法 UTF-8** 的歧义仍在：全部两字节字符中 8.0%、常用字中 19.2% 有歧义，
  影响「整条输出只有 1–3 个中文字」的情形（详见仓库根 README）。
- `test/integration.mjs` 是直接 spawn 真实子进程的 E2E，不经过沙箱 runner；验证真实链路要在
  只读会话里跑一条中文命令。
- 版本号未改（仍 `0.3.0`），因为这是本地副本，不是上游发布。

## 测试

```powershell
node --test --test-isolation=none test/decode.test.mjs test/collector.test.mjs test/docs.test.mjs test/mode-gate.test.mjs
```

43/43：decode 12、collector 23、docs 1、mode-gate 7。`test/run.mjs` 需要 spawn 子进程，
在沙箱内报 `spawn EPERM`，属既定边界。
