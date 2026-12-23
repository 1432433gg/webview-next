# 更新记录

## 2.0.0

- Pair with Reader Next 1.3.0. Choose the Lite shell or the Full browser with interactive prompts.
- Authenticate private calls, isolate browser state and stop single-use form replays.
- [Upgrade and rollback](releases/v2.0.0.md) using the two edition-specific image tags.

## 1.1.2

- 与 Reader Next 1.2.6 配对发布，使用现有浏览器验证接口和渲染逻辑。普通渲染、同站跳转和搜索 POST 行为延续 1.1.1。
- 镜像为 `ghcr.io/1432433gg/webview-next:1.1.2`，支持 `linux/amd64` 和 `linux/arm64`。回滚可使用 WebView Next 1.1.1 和 Reader Next 1.2.5。

## 1.1.1

- 在原有渲染时限内等待空白中间页更新或同站跳转，获取完成后的页面。触发搜索的 POST 请求只发送一次。
- 区分持续空白和加载超时。保留可读的零结果页面、图片页和只有可见控件的页面。
- 镜像为 `ghcr.io/1432433gg/webview-next:1.1.1`，支持 linux/amd64 和 linux/arm64。与 Reader Next 1.2.5 配对，回滚时使用 WebView Next 1.1.0 与 Reader Next 1.2.4。
- 起点「玄德」的公开复测未解析到书名或链接，真实书源搜索成功仍待验证。

## 1.1.0

- 新增交互验证渲染，支持 Reader Next 1.2.4 在书源工作区手动完成验证。
- 保留普通网页渲染兼容性。跨站重定向隔离验证状态，回到原站点时恢复适用的书源请求头。
- 镜像为 ghcr.io/1432433gg/webview-next:1.1.0，支持 linux/amd64 和 linux/arm64。

## 1.0.0

- 新增独立 Chromium 渲染服务，供 Reader Next 按需获取动态网页 HTML。

版本 v1.0.0 的发布工作流在原生 amd64 和 arm64 检查通过后，将双架构清单发布到 ghcr.io/1432433gg/webview-next:1.0.0。也可在该 Git 标签上手动触发；GitHub Release 的标题为 1.0.0。
