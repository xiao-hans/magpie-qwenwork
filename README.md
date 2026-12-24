# opencode-qwenwork

千问办公（QwenWork）的**零污染透传** [magpie](https://github.com/yetone/magpie) / [OpenCode](https://opencode.ai) 插件包，同时支持 **国内版（公有云 + 企业 VPC）** 与 **国际版（`qwenwork.ai`）**，兼容 Windows / macOS / Linux 及 OpenCode 1.x / 2.x。

> **核心承诺**：你的 `messages`、`system`、`tools` 与采样参数（`temperature`、`top_p`、`stop`、`response_format` 等）**逐字节原样送达模型**，绝不注入隐藏系统提示词、绝不改写身份句、绝不瘦身工具定义、绝不塞入额外 `cache_control` 标记。适合跑基准测试与对提示词洁净度有严格要求的 Agent 工作流。

---

## 与现有「Qoder · 千问办公」的区别

社区插件 `@magpie-community/opencode-qoder-auth` 同样提供了千问办公接入，但两者在协议链路和请求改写策略上完全不同：

| 对比维度 | `opencode-qwenwork`（本包） | `@magpie-community/opencode-qoder-auth`（Qoder · 千问办公） |
|---|---|---|
| **Provider ID** | `qwenwork-direct`（国内 + 企业 VPC）<br>`qwenwork-direct-intl`（国际站） | `qwenwork` / `qwenwork-enterprise` / `qwenwork-intl` |
| **调用端点与协议** | 复用 `@xiao-hans/dsh-qwen-connect` 的原生 MaaS 会话直连（`/api/desktop-sessions` + `/api/desktop/chat-modes`），按模型 `format` 原生走 `/v1/chat/completions`、`/v1/messages`、`/v1/responses` | 走 Qoder 私有协议 + Cosy RSA/AES 信封，把所有请求统一翻译成 Qoder 内部格式 |
| **提示词与请求体** | **零污染逐字节透传**：不注入任何系统提示、不改写身份句、不裁切 `tools`、完整保留所有采样参数 | 注入固定前缀（`"You are QwenWork (qw), a helpful assistant..."`）、正则改写身份句、抽离并重排消息、加 `cache_control`、丢弃 `temperature`/`top_p`/`stop` |
| **登录方式** | **双通道**：① 一键零配置复用本机登录态（桌面 App DPAPI / DSH / 已有 magpie 凭据）② 跨平台浏览器 PKCE 设备登录（公有云 & 企业 VPC） | 仅浏览器设备登录（无桌面 App / DSH 零配置复用） |
| **补偿能力取舍** | 不做假工具补偿（例如不对 `response_format` 伪造 `StructuredOutput` 工具），保持基准与实测结果纯净 | 针对部分场景做客户端改写与补偿 |

**该装哪一个？**
- 需要跑评测、保留原始提示词与完整采样参数、或想零配置复用桌面 App / DSH / magpie 已有登录态 → 装 **`opencode-qwenwork`**。
- 已有 Qoder 订阅并希望在一个插件里同时管理 Qoder 与千问办公 → 装 `@magpie-community/opencode-qoder-auth`。
- 两者的 Provider ID 完全隔离，**可以共存**，互不冲突。

---

## 安装

### magpie

```bash
# 从 npm 安装（发布后）
magpie plugin add opencode-qwenwork

# 或从本地目录安装测试
magpie plugin add ./magpie-qwenwork
```

### OpenCode（1.x & 2.x 双面导出）

本包同时提供双面入口：
- `"main": "./opencode.mjs"` — OpenCode 1.x 与 magpie 宿主加载（仅导出插件函数 `QwenWorkDirectPlugin`、`QwenWorkDirectIntlPlugin`）。
- `"exports": { ".": "./opencode2.mjs" }` — OpenCode 2.x 加载（导出 `default { id, setup }`）。

---

## 登录方式

每个站点均提供三种登录入口（Windows / macOS / Linux 全平台支持）：

```bash
# 国内版（公有云 + 企业 VPC）
magpie plugin login qwenwork-direct

# 国际版（qwenwork.ai）
magpie plugin login qwenwork-direct-intl
```

1. **一键复用本机登录态（零配置）**：按顺序自动读取本机可用凭据，只读不修改原文件：
   - 本机千问办公桌面 App 登录态（Windows 通过 DPAPI 解密，macOS / Linux 走明文 JSON 兜底，并从 JWT `iss` 自动推导企业 VPC 网关）
   - 本机 DSH 已保存的 `dsh-qwen-connect` 凭据（或环境变量 `QWENWORK_CREDENTIAL_FILE` / `QWENWORK_INTL_CREDENTIAL_FILE`）
   - 本机 magpie 已登录的 `qwenwork` / `qwenwork-enterprise` / `qwenwork-intl` 凭据
2. **浏览器设备授权登录（公有云）**：打开千问办公官方 PKCE 设备授权页面完成登录。
3. **企业专属域名登录（VPC / 私有部署）**：输入企业域名（如 `your-company.vpc.qwenwork.cn`，也可通过环境变量 `QWENWORK_ENT_DOMAIN` 预填）后走无 `redirect_uri` 的企业设备授权流程。

---

## 已知边界与风险

1. **上游升级风险**：本插件依赖千问办公桌面端内部网关接口（`/api/desktop-sessions`、`/api/desktop/chat-modes`）。若上游协议变更，需随 `@xiao-hans/dsh-qwen-connect` 同步适配。
2. **不做客户端补偿**：如某些模型上游忽略 `response_format`，本插件不会自动伪造工具或追加提示词来模拟结构化输出。
3. **企业 VPC 的 `anthropic-beta` 白名单**：部分企业 VPC 网关会拒绝未知 `anthropic-beta` 请求头，本插件仅保留网关白名单内字段（`interleaved-thinking-2025-05-14`），请求体仍保持逐字节原样。
4. **跨平台桌面凭据**：自动解密桌面 App `auth-v2.dat` 仅支持 Windows DPAPI；macOS / Linux 请使用浏览器设备授权登录或明文凭据文件。

---

## 开发与测试

```bash
# 运行单元测试
bun test

# 沙箱 HOME 验证 magpie 安装
HOME=/tmp/magpie-sandbox magpie plugin add .
HOME=/tmp/magpie-sandbox magpie plugin list
```

## License

[MIT](./LICENSE)
