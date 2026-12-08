# 边界条件与逻辑漏洞审查（2026-12-07）

审查阶段确认 **11 项问题：2 项 P1、9 项 P2**，随后已逐项处理。检查覆盖服务、登录与账号存储、签到、签名桥与流式传输、请求调度、适配器、会话续接、工具解析、图片与项目路由、前端状态，并抽查启动脚本。采用源码审查和离线复现，没有调用真实账号、发送真实模型请求、领取奖励或执行示例工具命令。

**修复状态（2026-12-07）：**

| 编号 | 处理结果与回归覆盖 |
| --- | --- |
| B01 | 只解析明确的 `doubao-tool` 围栏，普通 JSON 原样展示；覆盖示例和工具交接。 |
| B02 | 真实单一客户端连接禁用跨账号自动接续，API 拒绝开启；历史配置按手动账号执行，前端说明官方账号必须匹配。独立模拟传输须显式声明能力。 |
| B03 | 记录本轮是否已放行领取；提交后的未知错误保留人工核对屏障，HTTP 500 及确认失败不自动重放。 |
| B04 | 更新同用户会话保留签到提交事实与尝试次数；提交前的凭据失败可由重新登录恢复。 |
| B05 | 由调用方期限控制业务请求；独立调用保留有界默认期限，等待页面 JSON 不再被 15 秒 CDP 命令期限截断，超时有独立分类。 |
| B06 | 身份接口按明确支持的 `data` 错误结构提取风险证据，进入账号暂停或冷却流程。 |
| B07 | 发送前预留绑定条数及最大合法游标空间，覆盖跨账号竞争、4 MB、ACK 前取消/失败和租约释放。 |
| B08 | 哈希数量或可选上下文容量超限时保留真实游标，省略前缀优化；后续用完整上下文续接，成功结果正常完成。 |
| B09 | 页面按 UTF-8 字节和块数控制在途内容，下游消费后归还 credit；Node 独立执行积压上限，取消唤醒等待并清理页面。 |
| B10 | 批次携带账号 ID 和会话版本，服务在排队前后及返回前校验；账号变化后停止余下模型，核对响应归属。 |
| B11 | 全量导出超限时展开账号选择器，允许单账号导出；桌面和 390px 浏览器交互验证通过。 |

最终全量检查：`pnpm check` 通过（75 个测试文件、1676 项测试，以及类型检查、构建、发行元数据和包校验）；浏览器交互检查 44 项通过，`pageErrors` 为空。补测还覆盖等待数据期间的 `return/throw` 取消、独立流超时立即丢弃旧缓存，以及旧页面缺少会话版本时成对省略可选绑定字段。当前不提供真实跨用户自动接续，不会放松签名身份校验。

下面保留审查时的触发条件与原始复现，便于追溯；代码位置指向审查时行号，修改后可能移动。

审查期间有本会话之外的任务更新工作区。下列结论按结束前的源码复核；首轮测试发现、随后被其他任务修复的前端迟到响应和存储引用泄漏不计入当前问题。静态审查及模拟测试不能证明已穷尽所有边界，尤其不证明真实官方页面和各操作系统的兼容性。

| 编号 | 优先级 | 触发条件 | 审查时后果 |
| --- | --- | --- | --- |
| B01 | P1 | 模型展示普通 JSON 格式的工具调用示例 | 示例被转成真实宿主工具调用 |
| B02 | P1 | 官方客户端登录 A，账号池从 A 自动换到 B | 严格桥拒绝 B，自动接续无法完成 |
| B03 | P2 | 签到已提交，但返回未知错误或确认失败 | 人工核对屏障被覆盖，一小时后自动再次提交 |
| B04 | P2 | 签到结果未知后，同用户重新登录或导入 | 当日屏障和尝试次数被删除，允许自动再次提交 |
| B05 | P2 | 流超过 180 秒，或 JSON 请求超过 15 秒 | 内层期限早于外层，正常请求提前失败且分类失真 |
| B06 | P2 | 身份响应在 data 内返回明确风控拒绝 | 风控被降级成身份未知，账号调度未暂停 |
| B07 | P2 | 本地已有 4096 条绑定，随后创建新会话 | 上游已接受后才报满，重复请求反复新建云端会话 |
| B08 | P2 | 历史消息哈希达到 4096 条 | 正文成功输出后，附加 assistant 哈希导致本轮失败 |
| B09 | P2 | 下游消费较慢或暂停，桥继续接收内容 | 无背压、无总字节上限的队列持续积压 |
| B10 | P2 | 模型批量测试期间，从其他视图切账号 | 同一批次在不同账号上执行，结果混合统计 |
| B11 | P2 | 合法账号集合的备份超过 2 MiB | 唯一导出按钮失败，提示的逐账号导出没有界面入口 |

**B01：普通 JSON 示例被当成工具指令。**

位置：[tools.ts:233](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/tools.ts:233)。约定的工具标记是 `doubao-tool`，但当没有解析到该标记时，解析器还扫描普通 `json` 围栏。只要对象的 `name`、`arguments` 匹配已声明工具和 schema，就会移除围栏并产生调用，不检查它是否只是说明性示例。

离线复现：用户要求“展示 bash 调用的 JSON 格式，只解释，不要执行”；模型正文明确说“下面仅为示例，不要执行”，随后展示普通 JSON 围栏。适配器仍输出完整 `tool-call-delta` 和 `block-end`，最终返回 `finish.reason.kind = 'tool-calls'`。测试只检查产生的协议事件，没有执行命令。

影响：教程、格式说明或用户要求的代码示例可能变成有副作用的操作。最终执行仍受 Harness 自身权限控制，此问题不等同于绕过宿主权限。建议只接受明确的工具标记，普通 JSON 始终作为展示内容；补充示例与实际调用相邻、普通 JSON 中出现未声明工具等用例。

**B02：自动换号与单一客户端身份互相冲突。**

位置：[client.ts:698](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/client.ts:698)、[client.ts:606](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/client.ts:606)。所有账号业务请求必须通过同一官方客户端签名，并要求客户端当前用户等于所选账号。账号池只改变本地绑定，不改变官方客户端用户，也没有每账号独立签名环境。

离线复现使用真实 adapter、DoubaoClient、liveBridge 和模拟 CDP，执行实际生成的页面程序：官方页面始终登录 A；A 返回明确的账号额度不足；账号池选中 B 后，B 的身份验证返回 `BRIDGE_ACCOUNT_MISMATCH`。聊天业务请求只发送了一次给 A，状态却已经记录“选择 B”。

影响：默认严格桥下，跨用户自动接续无法兑现；非官方客户端当前用户的后台账号检查和额度刷新也受同样限制。README 同时描述自动换号和不自动切换官方客户端账号，功能边界互相矛盾。建议为每个账号提供隔离且经过验证的签名会话，或在当前部署下限制账号池并给出明确能力提示；不要通过放松身份核验来修复。

**B03：提交后的未知错误会覆盖签到确认屏障。**

位置：[service.ts:438](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/service.ts:438)、[browser-checkin.ts:214](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/browser-checkin.ts:214)、[browser-checkin.ts:424](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/browser-checkin.ts:424)。领取放行前会持久化 `CHECKIN_UNCONFIRMED`，但后续 HTTP 500、未知业务错误或某些确认失败会产生 `CHECKIN_UPSTREAM_ERROR`；服务 catch 将原屏障覆盖成该错误。自动签到的人工确认列表没有该错误码。

离线复现：北京时间 09:00 放行一次领取，随后返回 HTTP 500 和未知业务码；保存状态变成 `CHECKIN_UPSTREAM_ERROR`。10:00 再运行自动签到，领取放行次数从 1 变为 2。首次请求是否已在上游生效无法由该错误确定。

建议以“是否已经放行提交”单独追踪结果不确定性；只有获得可证实的未提交或完成结果，才解除屏障。不要让一般错误分类覆盖已持久化的未知提交事实。

**B04：重新登录或导入会抹除同用户的签到屏障。**

位置：[store.ts:127](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/store.ts:127)、[store.ts:151](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/store.ts:151)。更新账号只保留 `success/already` 签到记录，删除所有错误记录，包括当日 `CHECKIN_UNCONFIRMED`、`CHECKIN_REWARD_FAILED` 以及 `attempts`。更新会话并不能证明此前领取没有生效。

两个入口分别离线复现：同一用户先提交领取并得到 `CHECKIN_UNCONFIRMED`，正常再次运行自动签到不会提交；随后同一 `userId` 重新登录或导入，账号 ID 保持不变，但签到记录消失。自动签到仍开启，后续领取次数由 1 变为 2。

建议将同一稳定用户的当日提交记录与 Cookie 生命周期分开保存，保留需要人工核对的结果及尝试次数。验证新登录可以解除登录失效状态，不应自动证明旧领取可以重做。

**B05：桥的固定超时早于调用方期限。**

位置：[bridge.ts:536](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/bridge.ts:536)、[bridge.ts:390](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/bridge.ts:390)、[bridge.ts:672](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/bridge.ts:672)。DoubaoClient 默认期限为 300 秒，但 renderer 流在 180 秒硬取消；JSON 页面期限为 30 秒，等待页面 Promise 的 CDP 命令却在 15 秒超时。

离线 fake-timer/CDP 复现：合法慢生成在 180 秒被页面取消，最终变成 `BRIDGE_TRANSPORT`，未等到客户端 300 秒期限，也没有 `WorkTimeoutError` 的阶段诊断；正常在 16 秒返回的页面 JSON，在 15 秒即报 `cdp timeout: Runtime.evaluate`。

建议贯通调用方剩余期限，分别管理连接、业务执行和清理期限；长时间等待页面 Promise 不应套用普通短 CDP 命令的超时。内部取消需要保留明确超时原因。

**B06：嵌套身份风控没有进入调度屏障。**

位置：[client.ts:712](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/client.ts:712)、[risk.ts:69](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/risk.ts:69)。桥页面能够保留 `data` 内的业务拒绝，身份有效性检查也读取这些字段；但风险分类只接收顶层错误码，遍历范围不包括该接口支持的 `data`，也没有在该层读取 `status_code`。

离线复现输入：`{"data":{"status_code":710022004,"decision":{"type":"verify"}}}`。实际得到 `BRIDGE_IDENTITY_UNCONFIRMED`，账号调度器仍可用，没有因明确验证拒绝暂停。后续请求可以继续进行身份核验。当前请求的业务操作仍被阻止，不存在跨账号发送。

建议在身份接口解析处针对其明确支持的错误结构提取风险证据，并复用现有暂停/冷却流程；保持有界解析，避免无差别递归任意业务数据。

**B07：本地存储已满仍先发送新建会话。**

位置：[adapter.ts:474](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/adapter.ts:474)、[adapter.ts:478](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/adapter.ts:478)、[conversations.ts:121](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/conversations.ts:121)。4096 条绑定和 4,000,000 字节是明确容量限制，但新绑定的容量检查直到收到上游 ACK 后才执行。

离线复现：预填 4096 条绑定，以新的同一 Harness `sessionId` 连续请求两次。两次均调用 `streamWorkChat` 并得到不同的云端会话 ID；保存 ACK 时才报容量满，该 Harness session 始终没有绑定。

影响：确定的本地容量错误会在上游已经接受生成后发生，用户重试可反复新建云端会话并可能消耗额度。建议发送前进行容量准入并预留最小游标空间；若 ACK 持久化失败，保留可恢复的信息及明确的“已接受”状态。还需覆盖总字节容量而非只有条目数。

**B08：长历史在成功输出后才撞上哈希数量上限。**

位置：[adapter.ts:622](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/adapter.ts:622)、[conversations.ts:80](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/conversations.ts:80)。存储最多接受 4096 个消息哈希；适配器接受该数量的历史，最终却还要附加本轮 assistant 哈希。

离线复现：4096 条交替 user/assistant 消息，每条内容只有 `x`，完整提示约 52 KB，远低于 262,144 字节限制。上游返回会话、正文和 done，正文已发给调用方；提交第 4097 个哈希时抛出“豆包会话绑定参数无效”，最终 `finish` 变为 error。工具 block 也在该持久化步骤前输出，完成语义因此不一致。

建议让前缀哈希缓存可安全降级：保留云端游标、丢弃超量前缀优化，或在发送前明确要求压缩。增加 4095、4096、4097 条及多段 assistant 输出测试，避免已成功生成因优化缓存限制变成失败。

**B09：签名桥没有消费背压或积压字节上限。**

位置：[bridge.ts:546](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/bridge.ts:546)、[bridge.ts:621](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/doubao/bridge.ts:621)。renderer 不断读取网络流并通过 binding 推送；Node 回调无条件 `queue.push`，不等待调用方消费，也不统计积压总字节。

离线复现：下游仅 `next()` 一次读到 8 KiB 后暂停；renderer 仍读完 1024 块、共 8 MiB，剩余约 8 MiB 内容进入桥队列。此数值是输入内容量，不是对 JS 实际堆内存的测量。增加内容会继续增加积压，后续 SSE 单帧限制无法约束已排队的多个分片。

建议引入按字节计算的高水位、消费确认和暂停读取机制，覆盖慢消费者、停止读取、取消时积压及持续大流；资源上限应作用于桥本身。

**B10：批量测试未绑定账号。**

位置：[client.js:1199](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/client.js:1199)、[client.js:965](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/client.js:965)、[service.ts:612](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/service.ts:612)。前端每个测试只发送模型 ID；服务每次按届时的手动当前账号取值。设置页批量测试期间跳过账号变更通知，Composer 或另一设置视图仍可以切换账号。

离线复现：在 A 上启动两个模型的批量测试，挂起第一个响应，从其他视图等价地切换服务当前账号为 B，触发后台同步，然后完成第一个响应。实际请求归属为 `first/A`、`second/B`，界面仍汇总“2 个通过”。

影响：不同账号的订阅、权限和额度结果混合，后续测试可能消耗用户没有打算用于该批次的账号额度。建议批次明确绑定账号 ID 与会话代次，服务端验证；或在账号变化时停止尚未启动的测试，并按实际账号展示结果。

**B11：超大备份的恢复操作没有 UI 入口。**

位置：[service.ts:251](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/src/service.ts:251)、[client.js:1291](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/client.js:1291)。本地逻辑状态允许 4 MB，而导出限制 2 MiB。服务支持 `{id}` 单账号导出，错误提示也要求“逐个导出账号”，但现有账号行只有改名、切换和移除，导出只有底部“导出全部”。

离线复现：保存 12 个符合现有校验的账号，每个含 75 个长度 2048 的查询值和约 32 KB Cookie；集合正常存储。导出全部得到 HTTP 413 / `BACKUP_TOO_LARGE`，逐账号调用 API 均成功，但前端不存在对应按钮。这里使用合法上限构造边界，不表示普通账号一定具有如此大的会话数据。

建议提供逐账号或分批导出入口，或在超限时自动生成满足导入限制的分卷。错误消息应指向用户实际能完成的操作。

原始复现证据保存在 [本机证据目录](/Users/huangjinhua/Desktop/workspace/dsh-doubao-dock/test-results/boundary-audit-2026-12-07)。该目录被仓库的 `test-results/` 规则忽略，不改动生产代码。共 6 个证据文件、14 项用例，保留的是审查时的缺陷断言及源码哈希，修复后执行会失败；当前期望行为已转入 `tests/` 的正常回归测试，请运行 `pnpm check` 验证修复。

```sh
node test-results/boundary-audit-2026-12-07/run-proofs.mjs
```

运行器将证据以随机文件名暂放 `tests/`，执行 Vitest，再清理自己的临时文件；所有账号、网络、CDP 和时间行为均为离线模拟。文件分别为 `adapter-cases.test.ts`、`service-cases.test.ts`、`transport-pool.test.ts`、`transport-boundaries.test.ts`、`frontend-cases.test.mjs`、`export-cases.test.ts`。

审查阶段的基线验证：`pnpm typecheck` 通过；`pnpm test` 为 **71 个文件、1590 项全部通过**；上述独立离线复现为 **6 个文件、14 项全部通过**；`git diff --check` 通过。当时既有测试全绿仍存在上述问题，因为断言没有覆盖这些跨层组合和边界。修复后的结果见文首。

已知的跨实例整文件覆盖、长期调度状态回收、自定义传输清理停滞等设计限制见 [2026-12-04 审查记录](AUDIT-2026-12-04.md)，不重复算作本轮新增发现。真实官方服务的风控形态、奖励是否到账和 Windows/Linux 的启动行为仍需独立实测。
