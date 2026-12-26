# WebView Next

[Reader](https://github.com/1432433gg/reader-next) 的独立网页渲染服务。有些书源要等网页脚本运行后才显示搜索结果、目录或正文。WebView 用 Chromium 加载这些页面，再把渲染好的 HTML 交给 Reader 解析，不需要访问 Reader 的数据库和书籍目录。

<a name="pinned-pair"></a>

## 版本选择

WebView 2.0.0 搭配 Reader 1.3.0 使用，按需要选一个版本就行。两个版本都内置中日韩字体，支持 `linux/amd64` 和 `linux/arm64`，同一版本在两种架构上用同一个镜像标签。

| 版本 | 适用场景 | 镜像 |
| --- | --- | --- |
| Lite | 只需加载动态网页，用 Chromium Headless Shell 渲染 | `ghcr.io/1432433gg/webview-next:2.0.0-lite` |
| Full | 还需要手动完成站点验证，用完整版 Chromium 渲染 | `ghcr.io/1432433gg/webview-next:2.0.0-full` |

两个版本平时都在后台运行。使用 Full 时，遇到支持的验证提示，可以在 Reader 里打开临时窗口，完成验证后继续搜索或加载章节。

## 使用

### 和 Reader 一起部署

两个服务部署在同一台机器上时，直接用 [Reader 的配套部署示例](https://github.com/1432433gg/reader-next#搭配-webview-使用) 就行，不用再单独启动一份 WebView。

<a name="fresh-installation"></a>

### 单独部署 WebView

在本仓库根目录运行下面的命令。首次部署用 `openssl rand -hex 32` 生成一个随机密钥，在 Reader 和运行 Compose 的终端里把 `WEBVIEW_INTERACTIVE_TOKEN` 设为同一个值。密钥保存在私有配置里，不要提交到仓库或写进浏览器配置。

用已发布的镜像启动，默认选 Lite。需要 Full 时，把第一行的 `lite` 改成 `full`。Compose 用本地镜像名，所以拉取后先给镜像加一个本地标签。

```bash
export WEBVIEW_EDITION=lite
export WEBVIEW_IMAGE=ghcr.io/1432433gg/webview-next:2.0.0-$WEBVIEW_EDITION
docker pull "$WEBVIEW_IMAGE"
docker tag "$WEBVIEW_IMAGE" "webview-next:2.0.0-$WEBVIEW_EDITION"
docker compose -f docker/compose.yml up -d --no-build --wait
```

也可以在对应架构的 Linux 主机上从源码构建，下面的命令和上面的镜像部署方式二选一。

```bash
export WEBVIEW_EDITION=lite  # 需要手动验证时改成 full
export REVISION=$(git rev-parse HEAD)
docker compose -f docker/compose.yml up -d --build --wait
```

启动后可以在容器里检查版本、接口鉴权和中文网页渲染。

```bash
docker compose -f docker/compose.yml exec -T webview node --input-type=module - < tests/container-smoke.mjs
```

### 连接 Reader

- **同一台主机**。把 Reader 加入 WebView 所在的私有 Docker 网络，在 Reader 里设置 `REMOTE_WEBVIEW_URL=http://webview:8050`。不用把端口映射到宿主机。
- **不同主机**。只在 VPN 内网地址上绑定端口，限制为 Reader 主机可访问。Reader 使用对应的内网地址或经过身份验证的 TLS 隧道，不要把 WebView 开放到公网。

`/health` 只检查进程是否正常。WebView 缺少密钥时无法启动。如果健康检查通过，但 Reader 调用接口返回 `404`，先检查两边的密钥是否一致。

容器里的服务和浏览器以普通用户 `node` 运行。保留仓库自带的 [seccomp 配置](docker/seccomp_profile.json)，确保宿主机允许 Chromium 沙箱使用用户命名空间。不要关闭沙箱。只用可信书源，并在宿主机上限制容器访问敏感网段。

### 升级和回退

升级前先备份 Reader 的数据和配置，保留原来的数据卷，重新创建 WebView 容器。Reader 的 `latest` 当前指向 `1.3.0`，需要固定版本时用 `ghcr.io/1432433gg/reader-next:1.3.0`。

需要回退时，恢复原配置，换回 Reader 1.2.7 和 WebView 1.1.2。需要恢复数据时，先把兼容的备份恢复到独立的数据卷。书源兼容性只在模拟环境中测试过，详见 [2.0.0 更新说明](releases/v2.0.0.md)。

<a name="development"></a>

## 本地开发

需要 Node.js 24 和 npm。启动前和容器部署一样，先设置 `WEBVIEW_INTERACTIVE_TOKEN`，用 `WEBVIEW_EDITION` 选择 `lite` 或 `full`。

```bash
npm ci
npx playwright install --with-deps chromium
npm test
npm run build
npm start
```

默认健康检查地址是 `http://localhost:8050/health`。配置项见 [环境变量示例](.env.example)，请求参数和错误说明见 [接口文档](docs/api.md)。

要对比精简版、完整版和有界面模式渲染模拟页面的表现，可以在桌面环境或 Xvfb 下运行 `node tests/measure.mjs output shell full headed`。

## 致谢

- [hectorqin/remote-webview](https://hub.docker.com/r/hectorqin/remote-webview)
- [microsoft/playwright](https://github.com/microsoft/playwright)
- [chromium/chromium](https://github.com/chromium/chromium)
