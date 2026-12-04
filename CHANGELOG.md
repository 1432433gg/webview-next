# 更新记录

## 1.1.0

- 新增交互验证渲染，支持 Reader Next 1.2.4 在书源工作区手动完成验证。
- 保留普通网页渲染兼容性。跨站重定向隔离验证状态，回到原站点时恢复适用的书源请求头。
- 镜像为 ghcr.io/1432433gg/webview-next:1.1.0，支持 linux/amd64 和 linux/arm64。

## 1.0.0

- 新增独立 Chromium 渲染服务，供 Reader Next 按需获取动态网页 HTML。

版本 v1.0.0 的发布工作流在原生 amd64 和 arm64 检查通过后，将双架构清单发布到 ghcr.io/1432433gg/webview-next:1.0.0。也可在该 Git 标签上手动触发；GitHub Release 的标题为 1.0.0。
