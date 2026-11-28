# Doubao Dock · 豆包驿站

把**豆包客户端「工作」模式的账号和模型**接入 DeepSeek Harness。界面参考 CodeArts Dock，采用宿主原生 LLM adapter、原生设置页与独立 bundle 入口。

本项目为第三方非官方插件，与豆包、字节跳动或 DeepSeek 无隶属关系。使用你本人登录的豆包账号及其可用工作额度；模型请求使用豆包工作服务的会话协议，不使用火山方舟 API Key。

![账号与额度界面（演示数据）](docs/assets/accounts-demo.png)

## 主要功能

- **登录豆包账号**：点击登录后打开独立 Chrome / Edge 窗口，扫码或手机号登录。采集同一次登录的 Cookie 与浏览器请求身份，不读取或改写现有豆包客户端和浏览器用户资料。
- **多账号管理**：保存、重命名、手动切换和移除本机登录会话。相同用户重新登录会更新会话。
- **工作模型目录**：读取豆包线上工作菜单，保留真实 `model_item_key`、模型名称、倍率角标和逐模型推理档位。账号下实际可用的模型以上游返回为准，不将截图中的模型名称当作永远有效的模型 ID。
- **流式回复**：将工作模式正文、可见思考和工具交接转换为 Harness 消息流，识别取消、超时、上游风控与流中断。
- **工具交接**：工作模式发来的本机操作只映射到该轮 Harness 已声明的工具；真正执行与审批由 Harness 完成。插件不直接执行上游 shell，不在用户目录冒充已经执行成功。
- **真实额度与只读检查**：读取账号状态和上游额度；未知额度不显示成零。账号检查与额度刷新不发送推理消息；“测试模型”会发送简短请求并消耗工作额度。
- **本机活动与诊断**：保留最近 200 条固定操作记录；诊断不包含 Cookie、浏览器身份、账号昵称、用户 ID、原始上游错误或对话。

## 本地构建与安装

需要 Node.js `^22.19.0 || >=24.9.0`。宿主接口已按本机 DeepSeek Harness `0.2.2-rc.5` 安装源码核对；尚未声明所有历史版本均兼容。

```bash
npm ci
npm run check
npm pack
```

然后在 Harness 插件管理中安装生成的 `dsh-doubao-dock-0.1.0.tgz`。支持本地目录安装的宿主也可以选择本项目的绝对路径。若使用命令行，请将 `YOUR_PROFILE` 换成自己的 profile，`/absolute/path` 换成本机项目位置：

```bash
dsh plugin --profile YOUR_PROFILE add /absolute/path/dsh-doubao-dock
```

本包未自动修改你的 Harness profile、重启客户端或发布到 npm / GitHub。不要同时启用另一个注册同名 `doubao` provider 的插件。

## 开始使用

1. 打开 **设置 → 豆包 → 账号**，选择“登录豆包账号”。本机需要可用的 Chrome 或 Edge。
2. 在独立浏览器中登录你的豆包账号。若页面提示仍需采集工作请求身份，请在该窗口切到**工作模式**并自行发送一次消息；插件不会为完成登录自动代发消息。
3. 登录成功后刷新工作模型目录。在“模型”页核对并启用所需模型，点击“保存模型配置”。
4. 在 Harness 对话模型选择器中选择 **豆包工作** 下的模型。

登录态失效或上游要求验证时，重新登录；插件不会绕过验证码、额度限制或会员权限。

高级导入支持本人会话的 Cookie、同次请求的 User-Agent、以及包含 `aid` 和 `device_id` 的稳定查询参数。仅有 Cookie 不足以代表工作协议已经可用。不要把这些内容发到聊天、工单或代码仓库。

## 模型与工具的边界

模型发现来自豆包工作菜单，不是方舟模型列表。倍率和菜单可能变化；目录可见也不保证该账号始终有调用权限。手动添加时使用客户端请求中的真实 `model_item_key`，不能使用 API 模型 ID 代替。

当前支持文本工作流与宿主工具交接。图片上传、生图、原客户端 CUA 和云电脑不在本版范围内。工具交接使用上游 `tool_local` 与 Harness 工具消息：向上游报告交接/未执行状态后，由宿主执行；下一轮将真实工具结果写回工作上下文。这不等同于上游同步 RPC 已拿到执行结果。

128000 的上下文配置是协议请求字节预算与 Harness 压缩策略之间的保守配置，并非对所有工作模型真实 token 窗口的承诺。实际请求仍受上游 UTF-8 请求大小限制；过大请求会明确报错。

## 独立开发预览

```bash
npm run dev -- --demo
```

打开终端显示的本机地址。演示模式使用临时假账号和模拟上游，页面有明显标识，不消耗真实额度。相同的 `client.js` 用于预览与 Harness，无另做一套静态界面。

```bash
npm run dev
```

非演示模式用 `.preview-data/` 保存独立开发数据，不读取已安装插件的本机账号。登录及真实“测试模型”会访问豆包服务。预览服务只绑定 `127.0.0.1`，不是需要随生产插件运行的代理。

## 目录结构

```text
src/
  index.ts          DSH Config、provider、目录与 HTTP 注册
  adapter.ts        原生 LLM 适配器 / 工作工具交接
  auth.ts           独立浏览器登录、会话验证与清理
  doubao/           豆包工作请求、SSE、菜单、额度及工具协议
  store.ts          本机账号、模型与活动的原子存储
  service.ts        设置页业务接口
  http.ts           JSON 路由、请求大小与同源检查
  protocol/host.ts  宿主适配基类与独立测试 fallback
client.js           宿主 React 模块，账号/模型/活动/诊断
cordis.patch.yml    只注册本插件，不改其它 provider 或压缩策略
locale/            插件管理元数据
icons/             插件图标
scripts/           发布入口检查、独立预览与浏览器交互验证
tests/             登录、协议、注册、数据与 UI 测试
docs/              实现说明、验证范围与演示截图
dist/              构建产物（npm run build）
```

## 数据保存与验证范围

会话保存在 `~/.config/dsh-doubao-dock/state.json`；`APPDATA` / `XDG_CONFIG_HOME` 设置时使用对应配置根目录。`DOUBAO_DOCK_HOME` 可指定独立目录。目录权限设置为 0700，文件为 0600；这是本机明文文件保护，**不宣称系统钥匙串或 DPAPI 加密**。详见 [SECURITY.md](SECURITY.md)。

离线测试和浏览器演示验证不等同于真实账号联调。本版不读取用户现有登录态来代替本人登录，也没有冒称对截图中的每个模型做了真实推理测试。私有服务接口更新可能需要适配。

参考实现及许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。核心同类参考为 [Wahwayhale/dsh-connect-doubao](https://github.com/Wahwayhale/dsh-connect-doubao)；设置界面参考为 [Jensen0925/dsh-codearts-dock](https://github.com/Jensen0925/dsh-codearts-dock)。模型接入检索来源为 [awesome-dsh-plugin](https://awesome-dsh-plugin.com/zh/model/)。
