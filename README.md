简体中文 | [English](./README_EN.md)

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/gate-of-ai/releases/latest)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-Apache--2.0-green)](./LICENSE)

# 万径通 · Gate of AI — 本机模型网关

万径通把多个模型供应商接入本机网关，为 Hikoo 和本机其他工具提供统一路由。它可以在 Hikoo 主应用中使用，也提供独立桌面窗口。

## 核心能力

- 用供应商预设配置上游并发现模型。
- 用虚拟模型组分层组织路由，支持会话粘性、健康探测与按策略故障降级。
- 在 Anthropic Messages、OpenAI Chat Completions 与 OpenAI Responses 之间转换请求，按上游要求补齐请求头。
- 由本机凭据库（Vault）隔离存放上游凭据，并为其他本机工具签发和吊销代理端点凭据。
- 配置全局或按上游使用的网络代理，按请求汇总用量、费用与预算。

## 下载安装

万径通独立窗口安装包在本仓发布。请从 [Gate of AI Releases](https://github.com/hikoohq/gate-of-ai/releases/latest) 选择适合系统与架构的 `Gate-of-AI-` 安装包。

在 Hikoo 内使用时，请从 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases/latest) 选择对应的 `Hikoo-` 主应用安装包。

## 从源码构建

使用 Git、Node.js 22.12 或更新版本与 pnpm 10.31.0。从本仓根目录开始。

1. 在相邻目录检出底座，以 `vortex.ref` 指定的提交为准。已有相邻副本时跳过克隆。

   ```sh
   git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai
   git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"
   ```

2. 在相邻的 `vortex-of-ai` 目录安装依赖并构建底座。

   ```sh
   (cd ../vortex-of-ai && pnpm install --frozen-lockfile && pnpm run build)
   ```

3. 在本仓安装依赖并构建插件与界面产物。

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

运行 `pnpm run verify` 检查仓库健康、类型与依赖边界，并执行测试。

单独运行时可用 `pnpm run build` 构建插件、`pnpm run typecheck` 检查类型、`pnpm run test` 运行测试，或用 `pnpm run check:boundaries` 检查依赖边界。单独运行 `pnpm run test` 前需先构建 `dist`。

## 相关仓库与许可

- [Hikoo 主仓](https://github.com/hikoohq/hikoo) 提供产品总览与主应用安装包。
- [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) 提供桌面基座与插件运行时。
- 本仓采用 [Apache-2.0](./LICENSE) 许可。归属声明见 [NOTICE](./NOTICE)。
