# AI 场景桥

在 Cocos Creator 里打开工程，让 AI 通过命令行或 MCP 查询**当前编辑器场景**、按需读 TypeScript 源码、预览参数差异。要修改场景时，插件通过 Creator 的编辑器接口执行操作，保存需要单独确认。

[下载安装包](https://github.com/x-i-a-o-ba/cocos-ai-scene-bridge/releases/latest) · [接入 AI](#接入-ai) · [按需查询](#按需查询) · [安全修改](#安全修改) · [常见问题](#常见问题) · [开发与维护](#开发与维护)

## 安装与自检

插件声明支持 Creator 3.8.0 及以上，已在 **Windows、Creator 3.8.8、Node.js 24** 上验证。命令行和 MCP 需要能在终端运行 `node`。插件随工程启动，无需单独启动服务或配置固定端口。

1. 在 [Releases](https://github.com/x-i-a-o-ba/cocos-ai-scene-bridge/releases) 下载随版本附带的 `AiSceneBridge_*.zip`，解压到**工程根目录下的 `extensions/`**。检查路径为 `extensions/ai-scene-bridge/package.json`，中间没有多套一层目录。
2. 用 Creator 打开工程和一个已保存的场景，进入 **工具 → AI 场景桥**。先核对工程路径、场景和保存状态。首次试用建议点 **切为只读**。关闭面板后服务仍会运行。
3. 在**工程根目录**打开终端。以下命令可直接用于安装了插件的工程，无需母版的 npm 脚本。

```sh
node --version
node extensions/ai-scene-bridge/Scene.cjs doctor
node extensions/ai-scene-bridge/Scene.cjs context
node extensions/ai-scene-bridge/Scene.cjs help
```

`doctor` 应返回 `online: true`。确认 `project` 指向当前工程，`scene` 是要操作的场景，`readOnly` 与面板一致。`context` 还会列出根节点和试玩入口。普通工程未使用本模板时，可能没有 `GameBootstrap` 或失败开关。

> 若 `dirty` 为 `true` 或无法确认，先保留现场，核对未保存修改的来源。不要自动保存、丢弃或切换场景。

## 每次操作用了多少 Token

从 **工具 → AI 场景桥 → 最近操作** 查看。每行显示一次调用的耗时、请求、返回和合计，悬停可看完整操作名。上方累计从本次扩展启动或上次「清零」开始，包含已滚出最近 12 条记录的调用。关闭面板不会清零，重载扩展会清零。

- 统计范围是本工程桥接服务收到的 CLI 和 MCP 操作，以及在线时上报的 `code` 查询。失败时计入错误文本。面板轮询、MCP 握手、离线查询和未抵达服务的请求不计入。
- 使用内置 `o200k_base` 词表在本机估算。请求按桥的操作名和参数 JSON 计算，返回按紧凑 JSON 或错误文本计算。超长连续片段分块处理。只保留计数和操作元数据，源码查询仅上报数字及成功状态。
- 这里显示的是工具传递的文本量。模型、缓存、完整对话上下文、推理、工具定义和客户端包装都会影响实际用量，计费以 AI 客户端或服务商为准。统计中的操作显示 `…`，超过统计容量或分词失败显示 `—` 并提示未计入次数。

## 接入 AI

### 能运行终端的 AI

在面板点 **复制开工指令**，粘贴到以本工程为工作目录的 AI 会话，再追加具体需求。例如，先在 Creator 层级管理器里选中一个节点，然后发送下面这段话。

> 先核对当前工程、场景和未保存状态。只读检查我选中的节点，列出路径、组件和局部位置。只返回相关字段，不要改动或保存场景。

也可以直接在终端检查选区。

```sh
node extensions/ai-scene-bridge/Scene.cjs selection
node extensions/ai-scene-bridge/Scene.cjs find --selected --fields "position,scale"
```

### Codex 和其他 MCP 客户端

展开面板的 **MCP 接入**，按客户端选择一种方式。

- **Codex**：点 **创建 Codex 配置**，只在本工程新建 `.codex/config.toml`。已有配置时点 **复制 TOML**，将服务段合并到现有配置，避免重复定义 `cocos_scene`。从工程根目录重新打开受信任的项目。
- **其他客户端**：点 **复制 JSON**，把 `cocos_scene` 合并到客户端的 MCP 服务列表。也可运行下方命令生成 JSON。工程移动后重新生成带绝对路径的配置。

```sh
node extensions/ai-scene-bridge/Scene.cjs mcp-config
```

重启或重连 MCP 后，先调用 `cocos_read`，参数为 `{"op":"context"}`。默认 `--lean` 模式只注册 4 个工具。去掉启动参数 `--lean` 可切换到完整模式，查询会拆分为 `cocos_context`、`cocos_find`、`cocos_code` 等工具。

| 精简模式工具 | 用途 | 参数示例或约束 |
|---|---|---|
| `cocos_read` | 查询选区、节点、参数、源码等 | `{"op":"find","selected":true,"fields":["position","scale"]}` |
| `cocos_refresh` | 让 Creator 重新导入资源 | `{"url":"db://assets/Script"}`，按工程实际目录填写 |
| `cocos_batch` | 批量预览或写入 | 必须传 `scene`、`steps` 和布尔值 `dryRun` |
| `cocos_save` | 保存场景 | `scene` 必须与本次 MCP 会话成功批量写入的场景一致 |

`cocos_read` 的 `op` 可选 `context`、`selection`、`find`、`diff`、`code`、`tree`、`node`、`components`、`refs`、`preview`。MCP 的 `preview` 对应命令行的 `preview-url`。

## 按需查询

### 场景和参数

先用 `find` 缩小范围，缺少细节再读 `node`。下面第一条适用于任意已打开的场景，其余以试玩母版为例，请按实际节点和组件名替换。

```sh
node extensions/ai-scene-bridge/Scene.cjs find --limit 5
node extensions/ai-scene-bridge/Scene.cjs find --component PlayerRockerMove --fields "moveSpeed,rotateSpeed"
node extensions/ai-scene-bridge/Scene.cjs node UIRoot --field UiMainl.enableFailure
node extensions/ai-scene-bridge/Scene.cjs find --component AudioController --fields "audioList[0]"
```

- 路径从场景根下的第一层开始。节点重名时，取返回的 `uuid` 字段，拼成 `uuid:实际编号` 定位。选区 `--selected`、单节点 `--path`、子树 `--under` 三选一。
- `find` 默认每页 10 条，`--limit` 可设 1～50。把返回的 `next` 传给 `--offset` 看下一页。加 `--compact` 输出单行 JSON，加 `--pretty` 展开。
- 数组默认只显示长度，`[0]` 取第一项。遇到 `omitted` 或要编辑整表时，用 `node 节点路径 --field 组件.字段` 读取完整值和数组新增项的默认值。

### 反复检查只看变化

下面的 PowerShell 示例以母版的 `UIRoot` 为例。首屏只显示 3 条，跟踪范围仍覆盖所有匹配节点。

```powershell
$bridge = 'extensions/ai-scene-bridge/Scene.cjs'
$first = node $bridge find --under UIRoot --track --limit 3 | ConvertFrom-Json
$first.rows
node $bridge diff $first.since
```

- 返回 `{"unchanged":true}` 时继续用原编号。有变化时先用 `diff` 逐页读取 `more`，下一轮改用新的 `since`。
- 未指定字段时跟踪路径、组件和节点启用状态。需要比较数值时，首次查询就加 `--fields`。指定字段后只比较路径和所选字段。
- 记录保存在插件内存中，最多 12 份，闲置 30 分钟过期。切换场景、重载插件或记录过期后重新运行 `find --track`。跟踪节点详情最多 50 个，范围过大时加 `--under` 或 `--component`。

### TypeScript 源码

先读接口和行号，再按需读取方法。以下示例使用母版类名。源码查询只读取磁盘上已保存的 `assets/` 下的非声明 TS 文件，不运行游戏脚本。首次用 Creator 打开工程生成类型声明后，通常可离线查询。

```sh
node extensions/ai-scene-bridge/Scene.cjs code GameBootstrap --member finishGame
```

下表中 CLI 参数接在 `node extensions/ai-scene-bridge/Scene.cjs` 后面。

| 目标 | CLI 参数 | 精简 MCP 的 `cocos_read` 参数 |
|---|---|---|
| 查公开接口 | `code GameBootstrap` | `{"op":"code","component":"GameBootstrap"}` |
| 包含非公开成员 | `code GameBootstrap --all` | `{"op":"code","component":"GameBootstrap","mode":"all"}` |
| 读一个方法 | `code GameBootstrap --member finishGame` | `{"op":"code","component":"GameBootstrap","field":"finishGame"}` |
| 查直接导入和使用者 | `code ObjectPoolManager --deps` | `{"op":"code","component":"ObjectPoolManager","mode":"deps"}` |
| 搜索类型和成员 | `code --search finishGame` | `{"op":"code","mode":"search","component":"finishGame"}` |

类型重名时指定带引号的 `"assets/.../文件名.ts"`，同文件的多个类有同名方法时指定 `--member 类名.方法名`。长方法或列表返回 `next` 时，用原查询加 `--offset` 续读。依赖分析识别相对路径、`db://assets/`、静态转出和字面量 `import()`，无法覆盖任意路径别名、动态拼接或场景绑定。

## 安全修改

### 先预览，再决定是否写入

以下 PowerShell 示例**只预览**母版中 `WorldRoot.active` 从开启变为关闭的差异。示例会检查场景地址和未保存状态，并显式传入 `dryRun = $true`，可在只读模式下运行。

```powershell
$bridge = 'extensions/ai-scene-bridge/Scene.cjs'
$ctx = node $bridge context | ConvertFrom-Json
if ($ctx.scene -ne 'db://assets/Scene/Framework_Template.scene' -or $ctx.dirty -ne $false) {
    throw '请核对当前场景和保存状态'
}
$plan = @{
    scene = $ctx.scene
    dryRun = $true
    steps = @(
        @{ op = 'set'; path = 'WorldRoot'; field = 'active'; value = $false }
    )
}
$plan | ConvertTo-Json -Depth 5 -Compress | node $bridge batch
```

成功后查看 `result` 中的 `before` 与 `after`。例如原本启用的节点会显示 `true` 和 `false`，编辑器里的节点仍保持启用。

1. 实际修改时，先换成目标业务场景和需要的字段。确认当前场景已保存，且没有其他人正在编辑。**CLI 省略 `dryRun` 会实际写入**，预览时始终显式传 `true`。
2. 只有已有字段的 `set` 支持预览。正式批量写入时，在面板切回可写，明确传 `dryRun: false`。创建和挂载组件的步骤 `create`、`add` 要排在 `set` 前。
3. `batch` 成功后不会自动保存。用 `find` 或 `node` 回读，并核对 Creator 的实际效果。确认没有混入其他改动后，才用 Creator 保存、CLI 的 `save` 或本次会话的 `cocos_save`。
4. 报错时先查 `status` 并检查相关节点。插件会尝试撤回批量操作，恢复仍可能失败。不要直接保存、丢弃或重复执行。

### 资源和访问边界

- 只读模式阻止通过场景桥发起的写入，包括保存和刷新。它不会限制 AI 客户端本身的终端权限或文件编辑权限。
- 场景服务仅监听本机。工程的 `temp/ai-scene-bridge.json` 含连接口令，禁止上传、粘贴到对话或放进安装包。
- 数组通过 `set-json` 整表提交，长度以输入为准。缩短会删除尾项。先读完整数组，按索引核对已有行和新增行。
- 移动或改名资源用 `move-asset` 保留 UUID。删除前用 `refs db://assets/实际路径` 查静态引用，另查运行时拼接路径、资源加载和插件依赖。

## 常见问题

| 现象 | 处理方法 |
|---|---|
| 工具菜单没有 AI 场景桥 | 检查插件目录层级。在「扩展 → 扩展管理器 → 已安装扩展」刷新并启用 `ai-scene-bridge`。 |
| 无法连接或打开了多个工程 | 从目标工程根目录运行 `doctor`，核对路径。在对应工程面板点「修复连接」，再运行 `context`。 |
| MCP 找不到工具 | 确认客户端能运行 `node`、脚本路径有效、配置已加载。精简模式的查询统一用 `cocos_read`。 |
| 找不到 TypeScript | 用 Creator 打开工程生成 `temp`，或设置 `COCOS_CREATOR_PATH` 指向编辑器安装目录。也可使用工程本地的 TypeScript。 |
| 新组件查不到 | 先保存 TS 文件，使用 `refresh` 重新导入对应资源，检查 Creator 控制台编译错误，再用 `components` 查询。 |
| 返回 `dirtySource: "bridge"` | 插件记录过尚未确认保存的写入。核对实际修改，确认后再保存。不要靠重载插件解除提示。 |

## 开发与维护

仓库公开提供克隆和下载。只有维护者可以直接推送到本仓库。其他人可以在自己的副本中修改，或通过 Pull Request 提议变更。

在**新工程根目录**克隆到尚不存在的插件目录。已有安装目录时先保留本地修改，无需将 ZIP 安装和 Git 克隆叠加使用。

```sh
git clone https://github.com/x-i-a-o-ba/cocos-ai-scene-bridge.git extensions/ai-scene-bridge
```

使用 Git 安装的工程可以在工作区干净时更新。先运行第一行，确认没有本地修改，再运行第二行。

```sh
git -C extensions/ai-scene-bridge status --short --branch
git -C extensions/ai-scene-bridge pull --ff-only
```

先核对并处理场景里未保存的修改，再通过扩展管理器重载插件。重启已连接的 MCP 服务，用 `doctor` 核对版本并重新建立增量查询。

| 修改范围 | 源码入口 |
|---|---|
| Creator 场景操作、批量写入、本机服务 | [main.js](main.js)、[Service.cjs](Service.cjs) |
| 节点查找、增量比较、资源引用 | [Find.cjs](Find.cjs)、[Changes.cjs](Changes.cjs)、[AssetReferences.cjs](AssetReferences.cjs) |
| CLI、MCP、接入配置 | [Scene.cjs](Scene.cjs)、[Mcp.cjs](Mcp.cjs)、[Connect.cjs](Connect.cjs) |
| Token 统计、离线词表与许可 | [Usage.cjs](Usage.cjs)、[TokenCounter.cjs](TokenCounter.cjs)、[O200k.gz](O200k.gz)、[Tiktoken.LICENSE](Tiktoken.LICENSE) |
| 脚本索引、TypeScript 加载 | [Code.cjs](Code.cjs)、[Compiler.cjs](Compiler.cjs) |
| 面板、菜单与版本 | [Panel.html](Panel.html)、[Panel.css](Panel.css)、[Panel.js](Panel.js)、[package.json](package.json) |

**发布前**核对 `package.json` 版本、Git 标签和安装包版本一致。ZIP 顶层应为 `ai-scene-bridge/`，只打包插件运行文件。用新工程解压测试，再验证面板、CLI、MCP 和只读预览。母版的 `npm run verify`、`npm run preview:test`、`npm run bridge:pack` 由母版工程提供，独立插件仓库不包含这些脚本。
