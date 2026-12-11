# dsh-free-trae

维护 **TRAE** 与 **WorkBuddy** 两个渠道的 DSH 插件：登录、账号、模型目录、流式对话、积分显示、每日签到。

没有别的渠道，没有免登录中转池。当前版本 `0.3.3`。

## 能做什么

| 能力 | TRAE | WorkBuddy |
| --- | --- | --- |
| 登录 | 浏览器授权 + 手动粘贴回调地址 | 浏览器授权（插件自动轮询）或 API Key |
| 区域 | 国服 `trae.cn` / 国际服 `trae.ai` | 只有 `www.workbuddy.cn`（企业账号自动切 SSO 域名） |
| 账号 | 多账号、切换当前、退出、手动续期 | 多账号、切换当前、退出、手动续期 |
| 模型 | 实时拉 `get_detail_param` | 实时拉 `/v3/config`，回落个人模型接口 |
| 对话 | SSE 流式转发、工具调用、失败换号 | SSE 流式转发、工具 schema 裁剪、失败换号 |
| 续期 | refreshToken 轮换，临期自动续，401 强制续一次 | JWT `exp` 前 60 秒自动续，401 强制续一次 |
| 积分 | 可用积分（`ide_user_ent_usage`，仅国服） | 个人 / 企业积分（`billing/meter/*`） |
| 签到 | 每日签到（`checkin_credits`，仅国服） | 每日签到（`daily-checkin`，仅浏览器授权账号） |
| 计费倍率 | 目录里的实时倍率（`display_contact_config`），缺失回落官方文档 | 上游不提供，不显示倍率标签 |

模型会分别以 provider `trae` / `workbuddy` 出现在 DSH 的模型选择器里。
TRAE 从目录的 `display_contact_config` 解出实时 `consumption_rate.data.rate`，
有活动折扣时显示 `×原价→×现价`。目录没给倍率的模型才回落官方文档公布的
「积分消耗速度」，其余不显示（不臆造 ×1）。

## 安装

```bash
cd dsh-free-trae
npm pack
# 用你的 DSH 安装插件的方式安装生成的 tar 包，例如：
dsh plugin install ./dsh-free-trae-0.3.3.tgz
```

也可以直接把这个目录放进 DSH 的插件目录，或用本地路径安装。安装后重启 DSH，设置页会出现 **TRAE / WorkBuddy** 分区。

要求 Node `^22.19.0 || >=24.0.0`（用内置 `fetch`）。

## 使用

### TRAE

1. 设置 → 选区域 → **生成登录链接**。
2. 浏览器会打开 TRAE 授权页；登录成功后页面跳到 `http://127.0.0.1:18080/authorize?...`。
   **页面打不开是正常的**——本插件不监听这个端口。
3. 复制地址栏里的**完整地址**，粘回面板，点 **完成登录**。

回调地址里有 `refreshToken` / `userInfo`，属于登录凭据，不要发给别人。

> 只支持 `refreshToken` 形式的回调。如果上游改成 PKCE `code` 回调，登录会明确报错，不会静默失败。

### WorkBuddy

两种方式，任选一种：

1. **浏览器授权（推荐）**：点 **浏览器授权登录**，浏览器打开 WorkBuddy 登录页；插件在后台每 1.5 秒轮询一次，
   登录完成后面板自动接上（不用回填任何链接，10 分钟内有效）。**只有这种方式支持积分与签到。**
2. **API Key**：在 <https://www.workbuddy.cn/profile/keys> 生成 key 后粘贴到卡片里。
   API Key **只能对话**：查不到积分（上游 401），也不能签到；账号列表里会明确标成 `API Key`。

## 积分与签到

每个渠道的卡片底部各有一个独立的签到区：

- 每个账号旁边显示**当前可用积分**，上方有「账号 / 积分合计 / 上次签到」概览；查不到会显示 `—（原因）`。
- 勾选「定时」并设置时间（`HH:mm`），保存后每天到点自动跑；DSH 需保持运行。
- 「立即签到」只签当前渠道，结果显示在卡片里（成功 / 今日已签 / 待刷新 / 无资格 / 不支持 / 失败）。

说明：

- **TRAE 只有国服支持积分与签到**；国际服的 ug 协议未实测，会明确显示「不支持」，不会拿国际 token 去打国服接口。
- **WorkBuddy 的 API Key 账号不支持积分与签到**，会显示「API Key 不支持」。
- WorkBuddy 签到被拒但积分接口仍可用时，会提示「这次签到只能在 WorkBuddy 桌面端完成」。
- 积分/签到都是私有接口，可能随上游变化失效。

## 文件结构

```
index.js                 Host 半身：cordis 插件入口、HTTP 路由、账号 CRUD
client.js                浏览器半身：设置页 TRAE / WorkBuddy 卡片（无构建步骤，只用宿主提供的 react）
src/adapter.js           宿主 LLM 适配器：选号/续期/换号/事件翻译（trae + workbuddy）
src/store.js             ~/.dsh/free-trae/accounts.json + settings.json（均 0600）
src/http.js              fetch 封装、SSE 拆帧、静默超时看门狗
src/messages.js          harness 消息块 → OpenAI messages
src/emit.js              上游增量 → 宿主 block-start/text-delta/tool-call-delta/block-end/usage/finish
src/trae/auth.js         OAuth 地址、回调解析、ExchangeToken、GetUserInfo、续期
src/trae/models.js       get_detail_param → 模型清单（10 分钟缓存）
src/trae/upstream.js     llm_utils_chat：请求体改写 + output/done/token_usage/error 映射
src/trae/credits.js      国服 ug：积分查询 / 签到状态 / 签到（含设备身份派生）
src/workbuddy/auth.js    state 登录 / 轮询 / accounts / API Key / JWT 到期判定 / 续期
src/workbuddy/models.js  /v3/config（按 cli agent 排序）→ 模型清单，回落个人模型
src/workbuddy/upstream.js /v2/chat/completions：请求体整形 + schema 裁剪 + SSE chunk 映射
src/workbuddy/credits.js billing/meter：个人 / 企业积分、签到状态与领取
src/checkin.js           积分汇总、签到执行器、定时调度（两个渠道互相独立）
scripts/selftest.mjs     离线自检：请求体、事件、账号库、SSE、WorkBuddy 解析（不发网络）
scripts/smoke-host.mjs   假 ctx + 真 http：路由、登录 URL、API Key 校验、404、预检
```

## 自检

```bash
npm run selftest
npm run smoke
```

`selftest` 覆盖 TRAE 回调解析与请求体改写、块事件收尾、账号库权限、SSE 拆帧、
积分/签到的解析与设备身份、签到时间判定、模型倍率标签，以及 WorkBuddy 的模型目录、
请求体整形与 schema 裁剪、SSE chunk、积分/签到解析、API Key 请求头、续期判定。
`smoke` 会真的起一个 `node:http` 服务，验证 Host 路由、登录 URL 生成、provider 声明、
API Key 登录参数校验、积分与签到接口（同样不联网）。

## 数据与安全

- 账号与 token 只写在 `~/.dsh/free-trae/accounts.json`，权限 `0600`。
- **token 是明文落盘的**（Node 侧没有 Android KeyStore 那种系统密钥库）。这台机器上的
  其它进程理论上读得到，介意的话请给磁盘加密或缩短账号寿命。
- HTTP 接口只返回掩码后的账号（不含 accessToken / refreshToken / API Key）。
- 插件不主动监听任何端口：Web 端挂在 DSH 自己的 webServer 上（同源 + CORS 预检），
  桌面端挂在宿主共享的 `/api` 通道上（Electron 用 IPC 桥，没有 webServer）。
- 不包含任何遥测；除 TRAE / WorkBuddy 官方域名外不发请求。

## 已知限制

- **逆向协议，随时会失效。** 版本常量：TRAE `0.1.52`；WorkBuddy `5.9.3`（CLI `2.165.0`）。
- 模型声明为纯文本：图片会降级成 `[image omitted]`，不做视觉请求。
- TRAE 模型目录用的是国服实测的 `get_detail_param`；国际服若拉不到目录，会退回 4 个兜底
  模型名（仍可尝试对话）。
- WorkBuddy 模型目录拉不到时返回空数组（宿主会丢弃空分组），此时模型选择器里没有
  WorkBuddy 条目；重新登录或稍后刷新即可。
- 只在“还没吐出任何内容”时换号，且最多尝试 2 个账号；已经出字后失败就按错误收尾。
- **TRAE 国际服不支持积分/签到**（ug 协议未实测，会明确标注）。
- **WorkBuddy API Key 不支持积分/签到**（上游 401，会明确标注）。
- TRAE 优先使用目录里的实时倍率（`display_contact_config.consumption_rate`），读到活动折扣时
  显示 `×原价→×现价`；目录没给才回落官方文档的基础值。会员档位、忙时/闲时会改变实际消耗。
- 定时签到依赖 DSH 进程常驻；进程被杀期间不会补跑，重新启动后会补一次。
- 遇到 `RESOURCE_LIMIT` / `10605`：上游排队，插件会自动重试一次、并在多账号时换号；
  如果是 60 秒级长队列会直接提示「约 N 秒后重试」，此时重发或换模型即可。
  它也会让宿主的自动上下文压缩失败（报 “context compaction failed”），属于临时限流，不是账号坏了。
- 遇到 TRAE `code=4011`（`exceeded the rate limit`）：账号级限流，插件不再做无意义重试，
  直接提示「请求过于频繁」，并会在多账号时自动换号；等几分钟或换账号 / 模型即可。
- WorkBuddy 网关只接受首条为 system 的流式请求，插件会自动补 system 并把工具 schema
  裁剪成它认的子集；如果仍回 `11133`，请减少/简化工具定义。

## 协议来源与致谢

- [玖念/traework2api](https://github.com/jiunianyyds/traework2api-android)：TRAE 登录/聊天
  （Kotlin 参考实现）。
- [hulibuld/dsh-get-it-for-free](https://github.com/hulibuld/dsh-get-it-for-free)：DSH 插件宿主接线、
  TRAE 手动回调思路（TypeScript 参考实现）。
- **workbuddy-cli 1.5.0**（`bin/session-auth.mjs`、`bin/wire.mjs`、`bin/workbuddy.mjs`，第三方
  开源 CLI，实测）：WorkBuddy 的鉴权头、浏览器授权 / 轮询、`/v2/chat/completions` 请求体整形、
  工具 schema 裁剪、积分与签到接口。

本项目是重新实现的精简版（MIT），不包含上述项目的渠道包与二进制。

## 免责声明

本项目只用于协议研究与个人账号调试。逆向私有接口、多账号切换等行为可能违反
TRAE / WorkBuddy 的服务条款，可能导致限流或封号。请使用不重要的小号，并自行承担风险。
