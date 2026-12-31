# T-10 · 真实 Pi 模型回合验证记录

2026-12-31 · Worker（qoder-remaining worktree）· 依据 `/tmp/qoder-plan.txt` 与已批准实施边界

## 环境事实（已观测）

- 本机 Pi 1.4.0（`/Users/Admin1/.local/bin/pi`，与 `PI_VERSION` 固定值一致），Bun 1.5.0。
- 提供方经由 opencode-go 网关（`ANTHROPIC_BASE_URL` 等环境变量），选用最小成本模型 `opencode-go/glm-5.3-flash`、`opencode-go/deepseek-v4.1-flash`、`opencode-go/claude-haiku-5-5`；`beam-free`/`longcat-2.5-free` 返回 400「not included in OpenCode Go」（免费档不在套餐内）。
- 密钥仅经环境变量白名单透传（`*_API_KEY`、`*_AUTH_TOKEN`、`*_BASE_URL`、`ANTHROPIC_MODEL`），未打印、未落盘。

## 已执行的回合（共 5 次真实调用 + 2 次免费 400，全部 `maxToolCalls=1`、timeout 120s、失败不重试）

| # | 模型 | 结果 | usage（provider 上报） | 备注 |
| --- | --- | --- | --- | --- |
| 1 | glm-5.3-flash | rc=0，protocol success（disposition=started），agent_settled 正常 | in=530 out=322 total=852 cost=$0.0002405 | 注入 spawn 路径未加载 `-e bridge`（生产设计），模型未调工具 |
| 2 | glm-5.3-flash | rc=0，protocol success | in=530 out=253 total=783 cost=$0.000206 | PATH shim + 生产路径（含 `-e bridge`），模型仍称「工具不可用」 |
| 3 | claude-haiku-5-5 | rc=0，protocol success | in=4 out=306 cacheWrite=908 total=1218 cost=$0.0002669 | 模型明确回答「会话中无 taiyi_tool 可调用」 |
| 4/5 | beam-free / longcat-2.5-free | 400（模型不在套餐），错误回合 usage=0 | — | 免费档不可用 |
| 6 | deepseek-v4.1-flash | rc=0，protocol success | in=601 out=69 total=670 cost=$0.00013155 | 模型**尝试调用** taiyi_tool，但把工具调用以 DSML 文本形式输出（见下） |

## 零成本离线证明（配合真实回合）

- 工具注册：与 `PI_FLAGS` 完全一致的参数 + 扩展桥在真实 pi 上 `getAllTools()`/`getActiveTools()` 均仅含 `taiyi_tool`（probe `bridge3.ts` + `get_state`）。
- `--verbose` 下 message 事件含 `toolsAdded: [taiyi_tool]`，确认工具进入模型请求上下文。
- 第 6 回合：模型按名称/参数调用了 taiyi_tool，证明**工具定义确实到达模型**。

## 根因（已观测，提供方侧）

- openai-completions 路径（glm/deepseek）：deepseek 回合把工具调用以 `<｜DSML｜ invoke name="taiyi_tool">` 原始文本输出 —— 网关未把 `tool_calls` 结构化返回。
- anthropic-messages 路径（claude-haiku-5-5）：模型回答「无可调用工具」，疑似网关未透传 tools。
- 结论：`extension_ui_request → gate → extension_ui_response` 的完整工具回环无法经本机可用网关完成真实验证；协议回环本身由离线夹具与真实 pi 握手覆盖（`tests/remediation.test.ts` B2、`tests/adapter.test.ts` 夹具回放）。

## 结论

- [已观测] 真实 provider 往返、disposition/agent_settled/usage 事件形状与 `PiAdapter` 解析一致；usage 含 cacheRead/cacheWrite/totalTokens 与 provider 上报 cost，与离线夹具 `tests/fixtures/pi-live-deepseek.jsonl` 回放结果完全一致（in=601 out=69 total=670 cost=$0.00013155）。
- [待验证] 真实工具回环（受网关 tool-call 兼容性限制）；待具备兼容网关或直连凭据后，用 `TAIYI_LIVE_PI=1 bun test tests/live-pi.test.ts` 复验（测试已就位，单次尝试、失败即停）。
- 总成本约 $0.0008；无密钥泄露（日志与录制 JSONL 仅含 RPC 事件，无 env/密钥）。
