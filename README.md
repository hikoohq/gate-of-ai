# 万径通 · Gate of AI (`hikoo.gate-of-ai`)

Hikoo 官方模型网关插件：统一托管本机模型上游代理、协议适配、请求头补齐与 Vault 凭据隔离。

它支持多供应商路由与健康检查，桥接 Anthropic、OpenAI 和 Gemini 协议，并记录配额与用量。它可签发和吊销供其他应用复用的本机代理端点，既可嵌入 Hikoo，也可独立运行。

## 下载安装

万径通（Gate of AI）既内置于 **Hikoo** 主应用，也提供独立桌面应用安装包（`Gate-of-AI-*`），请前往 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases) 或 [Hikoo 官网下载页](https://hikoohq.com/download) 下载（macOS / Windows / Linux）。

> 所有 6 款 Hikoo 桌面应用均统一由 [`hikoohq/hikoo`](https://github.com/hikoohq/hikoo/releases) 发版，本仓不单独重复上传安装包。

## 从源码构建

1. 在本仓根目录操作。如果相邻目录还没有底座源码，先执行 `git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai`。再执行 `git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"`，检出本仓锁定的提交。
2. 在 `../vortex-of-ai` 目录执行 `pnpm install && pnpm build`。
3. 回到本仓根目录执行 `pnpm install && pnpm run verify`。
