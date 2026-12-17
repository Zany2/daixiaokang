---
title: BrowserFlow 浏览器工作流自动化使用指南
description: "通过一个参数化检索工作流，介绍 BrowserFlow 的 Windows 本地执行、Server 多客户端调度、Automa 工作流管理、执行结果回传、定时任务和大模型 Skill 接入。"
tags:
  - 技术开发
  - Go
  - 浏览器自动化
  - BrowserFlow
categories:
  - 技术
abbrlink: 87d0fac
date: 2026-12-17
updated: 2026-12-17
---

# 1、从一个重复的网页操作开始

打开业务系统、输入查询条件、点击检索、读取结果，再把数据整理到表格中。这类流程的步骤通常很固定，却需要人在浏览器里反复完成。

将操作编排成工作流之后，还会遇到进一步的需求。能否每次传入不同参数，能否在指定电脑上执行，能否定时运行，以及执行结束后如何取得结果。

**BrowserFlow 是一个浏览器工作流自动化平台。** 它集成 Automa 工作流，把流程管理、参数传递、浏览器执行、客户端调度和结果查看连接起来，也提供面向大模型调用的 Skill 导出能力。[项目仓库](https://github.com/Zany2/browserflow)。

本文以“传入关键词，执行网页检索，返回结果”为主线，依据 **2026-12-17 本地 `develop` 分支提交 `2c5a88d`** 的文档与代码整理。示例中的接口和运行方式对应这一版实现。[对应源码快照](https://github.com/Zany2/browserflow/tree/2c5a88df8d14708acddf69fd9508bf7e7d9116f6)。

<!-- more -->

# 2、先选运行模式

BrowserFlow 提供 Windows 本地模式与 Server 集中调度模式。开始使用前，先确定管理服务和执行浏览器分别运行在哪里。

| 项目 | Windows 模式 | Server 模式 |
| --- | --- | --- |
| 主要用途 | 本机自动化、工作流调试、本地大模型调用 | 多客户端任务分发、定时执行、集中查看结果 |
| 后端位置 | Windows 电脑 | 服务端 |
| 浏览器执行位置 | 本机受控浏览器 | 接入服务端的 Windows 客户端节点 |
| 业务存储 | BoltDB 本地文件 | PostgreSQL |
| 调度协调 | 本地执行链路 | Redis 在线状态、缓存及执行锁 |
| 主要页面 | 浏览器、工作流、大模型、对话 | 工作流管理、任务配置、执行记录、客户端 |
| 执行端入口 | `/#/browser-agent` | `/#/client-agent` |

配置中的 `app.mode` 决定运行模式，前端会根据后端返回的模式启用相应页面。本文先用 Windows 模式跑通流程，再介绍 Server 模式如何将同一个流程交给远端节点执行。

需要特别分清两个程序。**BrowserFlow Windows 模式**运行本机管理服务和控制台，**BrowserFlow Windows Worker**则帮助一台 Windows 电脑启动多个隔离浏览器，连接远端 Server 成为执行节点。

# 3、工作流从哪里来，谁负责执行

一个 Automa 工作流由相连的操作节点组成，例如打开页面、填写表单、点击按钮、提取文字和处理变量。BrowserFlow 围绕这些工作流提供管理与执行入口。

```text
工作流定义
    ↓
BrowserFlow 控制台或 HTTP 调用
    ↓
后端确定执行浏览器或客户端节点
    ↓ WebSocket 控制通道
执行端页面与 Automa 扩展
    ↓
浏览器完成页面操作
    ↓
回传状态、变量、表格及相关结果
```

项目主要目录可以按这条执行链理解。

| 目录 | 职责 |
| --- | --- |
| `frontend/` | Vue 3 控制台、工作流列表、任务页面及执行端页面 |
| `backend/` | GoFrame API、浏览器管理、任务调度、WebSocket 通信及结果处理 |
| `automa/` | 项目配套的 Automa 扩展源码 |
| `windows-worker/` | Windows 图形执行器原型，启动隔离的 Chrome 节点 |
| `workflows/` | 可导入的 `.automa.json` 示例 |
| `deploy/` | Server 配置与 Nginx 代理配置 |

后端使用 Go 1.25，浏览器控制包含 Rod 集成。前端使用 Vue 3、Vite 和 Element Plus。实际编译时应以仓库中的 `go.mod`、`package.json` 和锁文件为准。

# 4、先启动 Windows 本地模式

## 4.1、编译控制台与可执行文件

准备 Go 1.25+、适配项目前端依赖的 Node.js/npm，以及供自动化使用的 Chrome 或 Chromium。在项目根目录的 PowerShell 中执行以下命令。各阶段成功后，再执行下一阶段。

```powershell
# 编译前端。
Set-Location frontend
npm install
npm run build
Set-Location ..

# 将前端放入后端的嵌入目录。
New-Item -ItemType Directory -Force backend/internal/web/dist | Out-Null
Copy-Item frontend/dist/* backend/internal/web/dist/ -Recurse -Force

# 编译到独立的 Windows 运行目录。
New-Item -ItemType Directory -Force release/windows | Out-Null
Set-Location backend
go build -o ../release/windows/BrowserFlow.exe .
Set-Location ..
```

后端通过 Go 的 `embed` 机制嵌入前端文件，所以控制台更新后，也需要重新编译可执行文件。`backend/internal/web/dist` 中的内容应与这次生成的前端产物对应。

## 4.2、进入独立目录启动

首次使用时，在刚才生成的独立目录中启动程序。

```powershell
Set-Location release/windows
./BrowserFlow.exe --port 8001
```

Windows 启动逻辑会查找当前目录、可执行文件所在目录及约定配置目录中的 `config.yaml`。没有找到配置时，会在可执行文件目录生成 Windows 默认配置。若已经存在配置，需要确认其中 `app.mode` 为 `windows`。

```yaml
app:
  mode: windows
```

上面只是模式字段片段，需要合并到已有配置中。首次启动使用 `--port 8001` 时，生成的配置也会采用相应端口。随后访问本机控制台。

```text
http://127.0.0.1:8001/
```

Windows 模式的业务数据由 `localStorage.path` 指向的 BoltDB 文件保存。后续更新可执行文件时，应一并考虑配置与本地数据的保存位置。[启动配置源码](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/internal/configbootstrap/configbootstrap.go)。

## 4.3、准备受控浏览器

在“浏览器”页面创建或选择浏览器实例，配置浏览器程序和用户数据目录，然后启动。检查控制台中的浏览器运行状态和 Agent 在线状态，并在该浏览器中安装、启用项目配套的 Automa 扩展。

仓库提供了扩展源码和构建包。接入时应使用与当前 BrowserFlow 代码匹配的扩展版本，确认执行端能检测到 Automa，再开始导入流程。

执行端页面承担控制通信。运行工作流期间需要保持 `browser-agent` 页面连接，业务系统的登录也应在实际执行的这个浏览器实例中完成。

# 5、导入一个参数化检索工作流

## 5.1、从仓库示例观察流程

`workflows/` 中包含以下示例。

| 文件 | 可以学习的内容 |
| --- | --- |
| `普通检索.automa.json` | 基础浏览器操作流程 |
| `单参数检索.automa.json` | 通过触发器参数输入检索值 |
| `多参数检索.automa.json` | 传入多个参数 |
| `单参数检索返回值变量.automa.json` | 将结果写入返回变量 |
| `单参数检索返回值变量与表格.automa.json` | 同时产生变量和表格数据 |

其中“单参数检索返回值变量与表格”的源码示例，会打开 B 站页面，填写搜索关键词、触发检索、切换到结果标签页，读取一个结果标题，再写入变量与表格。

```text
输入 key_word
    ↓
打开页面 → 填写搜索框 → 触发检索 → 切换结果标签页
    ↓
读取结果标题
    ├─ 写入 browserflow_output 变量
    └─ 写入 title 表格列
```

可以先在受控浏览器的 Automa 中导入这个 JSON，打开编辑器检查节点和连线。外部站点的结构可能变化，使用时需要根据实际页面核对选择器和等待条件。[仓库示例目录](https://github.com/Zany2/browserflow/tree/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/workflows)。

## 5.2、让固定操作接受参数

这个示例在触发器中声明了一个必填字符串参数 `key_word`，填写搜索框时通过 Automa 变量模板读取它。

{% raw %}
```text
{{variables.key_word}}
```
{% endraw %}

调用方传入的参数对象可以是下面这样。

```json
{
  "key_word": "GoFrame"
}
```

后续检索其他内容时，只需要改变参数值。设计流程时，可以把关键词、日期、业务编号等变化项提取出来，并为参数写明用途、类型和是否必填。

`browserflow_output` 是示例及 Skill 使用的结果变量约定。工作流需要先实际创建这个变量，调用方再通过返回配置选择读取它。若使用其他变量名，应同步修改回传字段。

## 5.3、先在页面中验证一次

回到 BrowserFlow 的“工作流”页面，确认当前浏览器的工作流已被识别，选择检索流程，填写参数后执行。

第一次验证时可以同时观察三处内容。

1. 浏览器是否完成了预期的页面操作。
2. 执行是否到达最终状态，失败时具体卡在哪个步骤。
3. 返回变量和表格里是否出现了实际读取的结果。

只有页面动作和结果都符合预期，再继续配置远程调度或模型调用，排查问题会更直接。

# 6、通过接口运行并读取结果

## 6.1、先确认执行实例

Windows 模式下，可以先读取运行模式和执行端状态。

```powershell
$baseUrl = 'http://127.0.0.1:8001/api/v1'
Invoke-RestMethod -Uri "$baseUrl/app/runtime"
Invoke-RestMethod -Uri "$baseUrl/agents/status"
```

使用工作流页面或导出的 Skill 确认 `workflow_id` 和 `browser_id`，并检查对应执行端在线、Automa 可用。工作流属于具体的浏览器环境，调用时应使用实际持有该流程的实例 ID。

## 6.2、等待工作流完成

下面演示本地工作流运行接口。先替换两个 ID，再执行请求。

```powershell
$baseUrl = 'http://127.0.0.1:8001/api/v1'
$workflowId = '替换为实际的工作流ID'
$browserId = '替换为实际的浏览器实例ID'

$body = @{
    browser_id = $browserId
    variables = @{ key_word = 'GoFrame' }
    wait_result = $true
    timeout = 300
    return_data = @{
        variables = @('browserflow_output')
        include_table = $true
        table_limit = 20
    }
} | ConvertTo-Json -Depth 6

$response = Invoke-RestMethod `
    -Method Post `
    -Uri "$baseUrl/workflows/$workflowId/run" `
    -ContentType 'application/json; charset=utf-8' `
    -Body $body `
    -TimeoutSec 330

$response | ConvertTo-Json -Depth 12
```

接口使用统一业务响应结构，当前前端以 `code = 20000` 判断业务成功。查看原始 HTTP 返回时，需要结合业务码、提示信息和执行状态判断结果。

| 字段 | 用途 |
| --- | --- |
| `variables` | 传入工作流参数，本例提供 `key_word` |
| `wait_result` | 是否等待最终执行结果 |
| `timeout` | 同步等待的秒数，本例为 300 秒 |
| `return_data.variables` | 选择需要返回的 Automa 变量 |
| `return_data.include_table` | 是否返回表格数据 |
| `return_data.table_limit` | 限制直接返回的表格行数 |

`wait_result = false` 用于提交后再查询的场景，调用方应保留返回的执行 ID。`wait_result = true` 适合需要最终状态或数据的请求，HTTP 客户端和反向代理也要允许相应等待时间。

同步等待超时时，应先查看执行状态、记录及浏览器现场，再决定后续操作。表单提交等具有业务副作用的流程，尤其需要避免在状态不明时直接重复触发。[工作流 API 定义](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/api/workflows/v1/workflows.go)。

# 7、把流程交给 Server 集中调度

## 7.1、服务端与浏览器节点如何配合

Server 模式管理工作流资产、任务配置和执行记录，实际页面操作发生在接入的 Windows 浏览器节点上。

```text
管理控制台 / 外部 API / Cron
              ↓
        BrowserFlow Server
              ├─ PostgreSQL 保存业务数据
              └─ Redis 维护在线节点、缓存及执行锁
              ↓ WebSocket 下发
        Windows 客户端节点
              ↓
        Automa 执行浏览器流程
              ↓
        回传状态和结果到 Server
```

首先按仓库 Server 部署说明准备前后端构建产物、PostgreSQL、Redis 及 Nginx。仓库的 Compose 会挂载 `backend/browserflow` 可执行文件和 `deploy/server/config.yaml`，启动前要先完成编译，并核对存储连接、服务地址和入口配置。

Linux 上的基本构建顺序如下，在项目根目录依次执行。

```bash
cd frontend
npm install
npm run build
cd ..

mkdir -p backend/internal/web/dist
cp -R frontend/dist/. backend/internal/web/dist/

cd backend
CGO_ENABLED=0 go build -o browserflow .
cd ..

docker compose up -d
docker compose ps
```

这里显式使用静态构建，便于与仓库基于 Alpine 的运行容器配合。部署配置中的 `app.mode` 应为 `server`，数据库初始化和持久化卷也需要按实际环境准备。默认 Compose 的 HTTP 入口是 `8001` 端口。[Server 部署说明](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/README_zh.md#server-模式)。

## 7.2、客户端接入

在安装了配套 Automa 扩展的 Windows 浏览器中，打开服务端客户端入口。

```text
http://服务器地址:8001/#/client-agent
```

当前前端使用 Hash 路由，手工输入地址时需要保留 `/#/`。客户端页面保持在线后，Server 侧可以查看节点状态和工作流清单，再同步或导入所需流程。

客户端节点必须能够访问实际业务站点，并具备相应登录状态。尤其在专网或内网系统中，要核对执行电脑所在的网络和账号环境。

## 7.3、创建任务并选择执行目标

工作流描述浏览器执行什么，任务保存何时执行、带什么参数，以及交给哪个节点。Server 中可以基于已有工作流创建任务。

| 任务设置 | 示例或含义 |
| --- | --- |
| 任务名称 | 每日关键词检索 |
| 关联工作流 | 已同步的参数化检索流程 |
| 执行参数 `params` | `{"key_word":"GoFrame"}` |
| 调度策略 | 自动、指定 IP、指定节点、指定分组 |
| 繁忙策略 | 等待可用、失败或跳过 |
| Cron | 定时执行计划 |
| 超时与尝试设置 | 控制任务执行及等待可用节点的行为 |

服务端会结合在线状态及工作流清单选择执行目标。同一个节点的 Automa 流程可能切换标签页、修改变量或操作页面，因此后端使用 Redis 节点执行锁协调任务，目标是让同一节点同一时间执行一个工作流。

节点繁忙时，处理结果由任务策略决定。等待模式还受等待期限、尝试次数和重试间隔约束，配置时应结合工作流实际耗时。[任务调度与锁实现](https://github.com/Zany2/browserflow/tree/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/internal/controller/tasks)、[执行锁源码](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/utility/tasklock/tasklock.go)。

## 7.4、设置定时执行

项目将数据库中的启用任务同步到 GoFrame `gcron`。以六段表达式为例，每天上午 9 点执行一次可以填写下面的值。

```text
0 0 9 * * *
```

六段依次包含秒、分、时、日、月、星期。实际触发时间还要核对运行环境的时区。

当前实现启动时同步任务，随后每 30 秒检查一次配置变化。保存任务后，可以结合任务启用状态、节点在线状态和后端日志确认计划已加载。[定时调度源码](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/utility/taskcron/task_cron_scheduler.go)。

# 8、如何查看执行记录与回传数据

Server 的“执行记录”页面集中展示任务触发、执行节点、参数、状态、失败原因以及结果数据。返回的数据较大时，还可通过记录关联的结果文件查看。

排查某次执行时，可以沿着这条顺序核对。

```text
任务是否触发
    ↓
是否找到在线且拥有工作流的节点
    ↓
是否获得执行锁并成功下发
    ↓
浏览器实际执行到哪个步骤
    ↓
是否产生预期变量或表格
    ↓
结果是否已回传并写入记录
```

外部系统也可以运行已经配置好的 Server 任务。与前文 Windows 工作流接口相比，Server 任务接口使用任务 ID，并通过 `params` 传递运行参数。

```json
{
  "params": {
    "key_word": "GoFrame"
  },
  "wait_result": true,
  "timeout": 300,
  "return_data": {
    "variables": ["browserflow_output"],
    "include_table": true,
    "table_limit": 20
  }
}
```

该 JSON 对应 `POST /api/v1/tasks/{task_id}/execute`。调用时使用控制台创建的真实任务 ID，并按实际部署入口提供必要访问凭据。[任务 API 定义](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/api/tasks/v1/tasks.go)。

# 9、一台 Windows 电脑如何提供多个执行节点

仓库中的 `windows-worker` 提供 Windows 原生图形界面，可填写 Server 地址、选择 Chrome、设置节点数量和下载根目录，并从 ZIP 安装或更新 Automa。

每个节点使用独立的 Chrome profile 和下载子目录。它们分别打开客户端入口，接入 Server 参与调度。

```text
Windows 电脑
    ├─ node-1 → 独立 profile → 独立下载目录
    ├─ node-2 → 独立 profile → 独立下载目录
    └─ node-3 → 独立 profile → 独立下载目录
```

当前 Worker 是原型实现，节点数配置范围为 1 到 8。实际可并行多少节点，需要根据页面负载、内存、CPU 和登录环境验证。各 profile 的登录状态需要分别准备。

Worker 的配置、日志、扩展及运行数据集中保存在当前用户目录。

```text
%LOCALAPPDATA%\BrowserFlowWorker
```

扩展自动加载会受到浏览器版本及策略影响。应使用当前项目说明支持的浏览器环境，启动后实际检查 Automa 检测和一次完整执行。[Windows Worker 说明](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/windows-worker/README.md)。

# 10、把工作流导出成大模型可以调用的 Skill

## 10.1、导出的 Skill 包含什么

BrowserFlow 可以根据工作流生成 `SKILL.md`，整理流程名称、参数、调用地址、运行示例，以及状态和结果的读取方式。Windows 工作流导出还会带上对应浏览器实例信息。

一个完整调用过程可以按下面的顺序组织。

```text
理解用户需求
    ↓
选择工作流并补齐必填参数
    ↓
检查服务、执行实例与 Automa 状态
    ↓
调用运行接口
    ↓
读取执行状态、返回变量和表格
    ↓
根据实际结果回复用户
```

查询类需求通常需要等待执行结果，并明确请求返回变量。例如，读取检索值时选择 `browserflow_output`，需要表格时再启用 `include_table`。

使用导出的 Skill 时，模型所在的执行环境需要能访问导出文件中的 API 地址。`127.0.0.1` 指向调用方自己所在的环境，本机服务能访问并不自动意味着远端 Agent 也能访问。[Skill 生成逻辑](https://github.com/Zany2/browserflow/blob/2c5a88df8d14708acddf69fd9508bf7e7d9116f6/backend/utility/workflowskill/skill.go)。

## 10.2、本地模型对话与浏览器控制

Windows 模式提供大模型配置和本地对话页面，可以配置提供商、模型、API Key 和可选 Base URL，再使用本机浏览器能力。

“浏览器”页面还有“导出控制 Skill”入口。它生成直接控制浏览器的 Skill 包及 API 参考，涉及观察页面、定位元素、点击、输入、标签页管理和数据提取等操作。

对于步骤固定、输入输出明确的任务，可以先沉淀为 Automa 工作流。需要围绕当前页面临时组织操作时，可以使用浏览器控制能力。两种方式都应根据实际页面结果确认操作是否完成。

# 11、使用时需要关注的几个边界

浏览器流程会受到页面结构、登录状态、网络和执行环境影响。接入时，可以重点检查以下几项。

- **页面变化。** 搜索框、按钮或结果节点变化后，需要更新选择器和等待条件。
- **浏览器环境。** 实际运行的节点应具备目标系统的访问权限和登录状态。
- **控制通道。** 执行期间保持对应 Agent 页面在线，处理断线、超时和状态不明的执行。
- **结果定义。** 在工作流内明确写入返回变量或表格，再在请求中选择需要的输出。
- **入口访问。** 管理页面、API 和客户端入口会影响真实浏览器操作，部署时应按项目说明设置认证、授权和访问范围。
- **重复执行。** 填报、提交和导出等流程需要结合业务特性处理重试，记录足够的执行标识和结果。

本文的示例依据仓库文档及代码整理，撰文过程中进行了静态核对，未启动服务、浏览器或执行真实工作流。首次接入可先验证一个节点上的参数化检索，再扩展到远程任务、定时运行及模型调用。

**本文会随着 BrowserFlow 项目的更新持续更新，补充新的工作流管理、客户端调度、结果回传与大模型接入能力，并同步维护操作步骤和接口示例。**
