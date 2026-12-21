# Issue #445: Image Studio 分类卡片来源追踪

- 日期：2026-12-21
- 关联：#445 / #432 / #434
- 证据级别：已安装产物只读静态检查，不是运行时 V4/V5 或交互式安装版验收
- 结论状态：反馈文案的来源无法由现有样本唯一确定

## 结论

本机安装的 Sovrel 0.1.73 静态资源中，Image Studio 是 #370 的最小图库实现。其
JSX 只定义本地生成记录卡片，没有内置分类卡片、模板卡片、分类筛选或 ZIP 批量
下载。安装包静态资源和安装基线之前的 Git 源码中没有出现反馈中的完整分类文案，
因此不能把该反馈归因于 v0.1.73 的内置模板。

最接近现有实现的解释是：用户把某条生成记录卡片中的提示词，或图片像素内绘制的
分类界面，误认为原生内置控件。静态 bundle 只能证明代码定义了图库卡片，且提示词
和图片内容都可能显示这些文字；缺少原始截图与本地记录时，无法判定文字究竟来自
提示词、图片像素，还是未推送/本地修改的另一构建。

因此：

- 静态 bundle 中可确认的入口、JSX/事件目标和数据契约见下文。
- 原始报告中的“屋顶内景总览（带分类标注）”卡片未能复现。
- 不据此编造内置模板、固定分辨率或固定四张图片。
- 卸载注册表同时保留 0.1.64 旧项和 0.1.73 MSI 项；这是独立的安装器清理风险，
  本轮只记录，不执行卸载或清理。
- 本结论不替代独立 Reviewer/Verifier 对 #432/PR #455 的验收。

## 安装版本与可追溯性

当前安装文件与 Gateway 的只读核对结果：

- `ai-agent-workspace.exe` 文件与产品版本：`0.1.73`
- `gateway/version.json`：`{"version":"0.1.73"}`
- 注释标签 `v0.1.73` 指向提交
  `ff79f9f17004d5ad86ac43f7dcdb063ab8edbee0`
- 已安装 exe 和 Gateway 资源没有嵌入构建提交 SHA；标签关联只能证明材料版本
  对应，不能单独证明安装包字节由该提交确定性构建。

Windows 卸载注册表同时存在两条 `DisplayName=Sovrel` 记录：

| 注册表项 | DisplayVersion | InstallLocation | UninstallString |
| --- | --- | --- | --- |
| `HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Sovrel` | `0.1.64` | `C:\Program Files\Sovrel` | `C:\Program Files\Sovrel\uninstall.exe` |
| `HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{DE14B56C-EFE7-4C2B-A0DE-80180A0D0D7B}` | `0.1.73` | `C:\Program Files\Sovrel\` | `MsiExec.exe /X{DE14B56C-EFE7-4C2B-A0DE-80180A0D0D7B}` |

旧项指向的 `uninstall.exe` 文件版本也是 `0.1.64`，而当前 exe 与 Gateway 是
`0.1.73`。这是一项独立的安装器清理风险：旧式卸载项在 MSI 升级后仍与当前 MSI
项并存，可能留下重复或陈旧的应用与功能条目。本次没有运行任一种卸载程序，也没有
删除注册表项；实际卸载清理行为仍未验证。该问题不改变 Image Studio 的静态追踪
结论，也不应由本票顺带修改安装器。

本机安装产物的 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| `ai-agent-workspace.exe` | `d2b79bbc4f049b53334d81dbce89bebdc7e625ed5d709602d3e48107956133e0` |
| `gateway/version.json` | `46be3b5a777e967e5f38dd103ad99d075feaf8a90d68339b3f0061c069942212` |
| `gateway/web/assets/ImageStudioView-CpkrBdHd.js` | `135fa6f12e3a673d925fc06a09845d5a248ad1b8e0b4311a6f582d8fdb51e383` |
| `gateway/web/assets/76-image-studio-C23kBpCG.css` | `8ef2e05c045c3501ff1f32cc1910c60bd3766b84605d23c402add3ad1b0fcca4` |
| `gateway/server/dist/imageStudio/service.js` | `dcc54db3dd4b471194045fe201e8c4d2c64f8aa7e24672f35147d70448a18171` |
| `gateway/server/dist/routes/imageStudio.js` | `b2e7172ad9f907b1f68e67499ab21bdbc1567606616e31b88551d3082c77fb54` |

## 入口与静态 JSX/事件目标

基线源码的入口链路：

1. `web/src/views/shell/activityRegistry.ts:154` 注册内置 `image-studio` Activity。
2. `web/src/views/shell/ActivityCanvasHost.tsx:204` 按 Activity 懒加载
   `web/src/views/imageStudio/ImageStudioView`。
3. 安装版 `ImageStudioView-CpkrBdHd.js` 静态包含同一图库 JSX 和事件处理函数；
   本轮没有启动应用验证这些代码路径的运行时表现。

安装版静态 bundle 定义的 JSX 结构与事件目标：

- 卡片根是 `article.image-studio-card`，带
  `data-image-studio-item={item.id}`；其 JSX 属性没有定义 `onClick`、`role` 或
  `tabIndex`。
- `button.image-studio-thumb` 在 JSX 中绑定 `onClick` 到预览回调。
- `button.icon-button` 分别绑定复用参数、复制提示词、删除回调。
- `a.icon-button[download]` 指向该条记录的 `downloadUrl` 并带 `download` 属性。
- `p.image-studio-card-prompt` 的静态 JSX 只渲染 `item.prompt`（并设置 `title`），
  没有定义事件处理器、按钮语义或键盘处理。
- `div.image-studio-grid` 遍历生成记录；静态 JSX 中没有模板网格、分类标签或批量
  选择/打包控件。

基线源码对应位置为 `web/src/views/imageStudio/ImageStudioGallery.tsx:102` 至
`167`。安装版压缩包中同样存在 `data-image-studio-item`、`image-studio-thumb`、
`image-studio-card-prompt` 和单图 `downloadUrl`。

以上是安装 bundle 的静态代码事实，不是对运行时 DOM、焦点顺序、鼠标命中或键盘
行为的实测结论。

安装版压缩包中不存在以下产品标记：

- `data-image-studio-template`
- `image-studio-template`
- `downloadAll`
- `archive` 或 `zip` 的 Image Studio 批量下载路径

## 数据契约

安装版 `GET /api/image-studio/items` 返回已保存的生成记录。每条
`ImageStudioItemPublic` 主要包含：

```text
id, batchId, provider, model, prompt, negativePrompt, revisedPrompt,
params: { size, aspectRatio, quality, style, n, seed, responseFormat,
          steps, guidanceScale, extraParams },
filename, mime, bytes, url, downloadUrl, createdAt
```

关键语义：

- `prompt` 是用户提交并经服务端校验的文本，不是内置模板标题。
- `params.size` 是生成请求参数，例如 `1024x1024`；安装版没有解码后的
  `width` / `height`，因此不能把它当成已验证的原图像素尺寸。
- `batchId` 是单次生成批次的随机 UUID；服务端给同批次产出的图片写入相同值，
  但安装版 UI 没有按批次分组或批量下载。
- 安装版没有 `category` 字段，也没有分类计数。

安装版路由只有：

```text
GET    /api/image-studio/settings
PUT    /api/image-studio/settings
POST   /api/image-studio/generate
GET    /api/image-studio/items
GET    /api/image-studio/items/:id/file
DELETE /api/image-studio/items/:id
```

其中没有分类过滤、批量归档或 ZIP 下载路由。基线源码
`server/src/routes/imageStudio.ts` 与安装版 `routes/imageStudio.js` 的端点集合
一致。

## 全文检索结果

只读检索覆盖：

1. 本机安装版 `gateway/web` 与 `gateway/server/dist`。
2. `main` 基线提交 `4da043aece995a18e86d4ebdb7ded5c5c60030aa`。
3. `#432` 候选提交
   `1aad0ebd0114fe4c93defc57a49193812d2bd79c`。
4. 本地源码工作树（排除 `node_modules`、`.git`、`dist`、`.artifacts` 和
   `Cargo.lock`）。
5. 从已安装版本标签 `v0.1.73` 的提交
   `ff79f9f17004d5ad86ac43f7dcdb063ab8edbee0` 可到达的 775 个历史提交。

对以下完整反馈文案的结果：

```text
屋顶内景总览（带分类标注）
屋顶内景总览
内景分类
高清原图 6480 × 6120
打包下载全部四张高清 PNG
```

结果：

- 安装版资源与 `main` 基线 `4da043a` 产品源码：无匹配。
- 相邻源码工作树：仅在 `#432` 提交的测试中发现
  `屋顶内景总览`；该行断言通用模板**不包含**示例文案
  （`web/test/image-studio.test.ts:162`），不是产品文案或数据。
- 从安装基线 `v0.1.73`（`ff79f9f`）可到达的 775 个提交：无匹配。
- 在基线之后的候选提交 `1aad0eb` 单独检索：只命中上述否定断言测试。

`6480` 与 `6120` 作为普通数字会匹配无关文档与校验和，因此没有把它们单独出现
当作分类卡片证据。

证据文件自身必须写出这些检索词，因此使用 `--all` 或在包含本证据提交的新 ref 上
重跑会再次命中文档。本结论固定以安装基线 `ff79f9f` 为历史检索根；若要扩到基线
之后的新 ref，必须同时排除
`docs/issue-445-image-studio-source-trace.md`。该前置条件保证后续证据提交不会
改变历史检索结果。

## 原样复跑

以下 PowerShell 7 命令只读取安装目录，不启动应用，也不读取用户数据库：

```powershell
Get-ItemProperty `
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', `
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' `
  -ErrorAction SilentlyContinue |
  Where-Object DisplayName -eq 'Sovrel' |
  Select-Object PSPath, DisplayName, DisplayVersion, InstallLocation, UninstallString

Get-Content 'C:\Program Files\Sovrel\gateway\version.json'

$files = @(
  'C:\Program Files\Sovrel\ai-agent-workspace.exe',
  'C:\Program Files\Sovrel\gateway\web\assets\ImageStudioView-CpkrBdHd.js',
  'C:\Program Files\Sovrel\gateway\server\dist\routes\imageStudio.js'
)
Get-FileHash -Algorithm SHA256 $files

rg -n -F `
  -e '屋顶内景总览（带分类标注）' `
  -e '内景分类' `
  -e '打包下载全部四张高清 PNG' `
  'C:\Program Files\Sovrel\gateway\web' `
  'C:\Program Files\Sovrel\gateway\server\dist'

$baseline = 'ff79f9f17004d5ad86ac43f7dcdb063ab8edbee0'
(git rev-list $baseline | Measure-Object).Count
git log $baseline --oneline --extended-regexp `
  -G '屋顶内景总览|内景分类|打包下载全部四张高清 PNG|高清原图' -- .

git grep -n -F '屋顶内景总览' `
  1aad0ebd0114fe4c93defc57a49193812d2bd79c `
  -- web/test/image-studio.test.ts
```

预期：当前 exe 与 Gateway 版本为 `0.1.73`；注册表列出 `0.1.64` 旧项和
`0.1.73` MSI 项；哈希与上表一致；安装目录的文案检索无匹配；历史提交数为 `775`
且 `git log` 无输出；候选提交检索只返回否定断言第 162 行。历史命令不使用
`--all`，以免包含写出检索词的后续证据提交。

## 未复现部分与所缺样本

本票没有生成“问题卡片”截图，因为现有机器和安装资源中没有该卡片，且没有启动
安装版去读取用户本地图库或 Provider 数据。要在不接触私人数据的前提下完成来源
判定，需要用户补充以下任一最小样本：

1. 原始问题截图或短视频：必须包含完整窗口、Image Studio 入口、卡片及实际点击
   位置；敏感标题可以打码。
2. 对应本地生成记录的脱敏摘要：图片 ID、`batchId`、`model`、`prompt` 摘要、
   `params.size`、文件名和图片实际像素尺寸。无需提供密钥、Cookie 或完整私人提示词。
3. 若问题来自另一台机器或另一安装包：对应安装包 SHA-256、exe 版本和
   `gateway/version.json`。
4. 若运行时确认是 DOM 元素而非图片像素：该卡片的 role、accessible name、class
   和最近的 `data-image-studio-*` 属性。

判定步骤：

1. 对照完整截图确认文字位于 DOM 还是图片像素内。
2. 若在 DOM 内，查找最近的 `[data-image-studio-item]` 并核对 `prompt` 与记录摘要。
3. 若在图片像素内，则该“卡片”是生成图片内容，不是 UI 可点击控件。
4. 若两者都不成立，再用安装包哈希与版本确认是否来自其他构建。

## 对 #446 的解锁建议

#446 的原始阻塞是 #445。建议协调器按以下顺序处理：

1. 将本证据交给独立 Reviewer/Verifier。若其接受“原样复现缺少外部样本，但现有安装版
   数据契约已确认”，可将 #445 推进 Review 并完成结单证据；在此之前不手工清除
   原生 blocked-by。
2. #445 经独立确认后解除 #446 的阻塞。不要再次按旧描述实现一遍分类和 ZIP：
   `#432` 候选提交 `1aad0ebd0114fe4c93defc57a49193812d2bd79c`（PR #455）已经
   写入了通用模板、真实分类元数据和 ZIP 能力，且当前 CI 两项为成功，但尚无独立
   review。
3. 将 #446 改为对该候选实现的独立验证与缺陷收口：用四张可区分 PNG 验证解包内容、
   顺序和文件名，覆盖部分失败、空结果、1920×1080、1280×720 和窄屏截图；隔离
   Gateway 可证明 V4 合同，不冒充付费 Provider 或原始反馈的 V5 复现。
4. 若 #446 的剩余价值只重复 PR #455 已有测试，应由协调器在验证后明确合并或收窄，
   不要保留重复实现。

PR #455 的自动化结果只能证明其当前提交的受控测试和 CI 状态，不能解除原始反馈
“缺少截图与本地记录”的证据缺口。
