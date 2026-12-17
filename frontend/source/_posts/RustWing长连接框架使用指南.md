---
title: RustWing 长连接框架使用指南
description: "沿着一条 WebSocket 长连接的生命周期，介绍 RustWing 的连接接入、身份与会话、心跳保活、消息投递、资源限制、多节点路由和优雅关闭。"
tags:
  - 技术开发
  - Rust
  - WebSocket
  - RustWing
categories:
  - 技术
abbrlink: 92ea6e27
date: 2026-12-17
updated: 2026-12-17
---

# 1、从一条长连接开始

浏览器与服务端建立 WebSocket 连接之后，双方可以通过同一条连接持续交换消息。聊天、实时通知、在线状态和协作应用，都需要维护这样的长连接。

连接建立只是起点。服务端还要知道连接属于谁、同一个用户可以同时连接几台设备、如何发现已经失活的连接，以及消息应该发往哪一条连接。服务扩展到多台机器后，还要找到真正持有目标连接的节点。

**RustWing 是面向 Rust 实时服务的模块化 WebSocket 长连接框架。** 它把会话管理、心跳保活、连接策略、有界发送队列和分布式路由组织为可以组合使用的模块。业务服务通过这些能力接入长连接、定位连接并发送消息。[项目仓库](https://github.com/Zany2/rust-wing)。

本文沿着一条连接的生命周期介绍它的使用方式。内容依据 **2026-12-17 本地 `develop` 分支的提交 `d2f691b`** 整理。当前 workspace 版本为 `0.0.1`，项目仍在早期阶段，接入时应核对所用版本的 API。[对应源码快照](https://github.com/Zany2/rust-wing/tree/d2f691b85ae479469484fc1943e75533a39cb0a7)。

<!-- more -->

# 2、长连接经过哪些阶段

从 HTTP 请求到最终释放资源，一条 RustWing 管理的连接大致经过以下过程。

```text
客户端发起 WebSocket 请求
          ↓
应用认证，构造 Identity
          ↓
检查接入状态，升级 WebSocket，注册 Session
          ↓
持续收发消息、上报心跳、更新活跃状态
          ↓
根据用户、客户端或 Session 定位消息目标
          ↓
本地入队，或通过节点通道交给持有连接的节点
          ↓
客户端离开、连接失活、主动断开或服务关闭
          ↓
关闭传输任务，移除会话，清理在线路由
```

仓库按这些职责拆成了四个 crate。

| Crate | 在连接生命周期中的作用 |
| --- | --- |
| `rust-wing-core` | 管理身份、会话、连接策略、心跳、资源预算和消息路由 |
| `rust-wing-axum` | 接入 Axum WebSocket，处理认证钩子、升级及实际网络收发，并提供 HTTP 发送与诊断接口 |
| `rust-wing-adapter` | 接入在线状态存储和节点消息通道，提供内存及可选的 Redis、NATS、Kafka 适配能力 |
| `rust-wing-example` | 展示如何把 HTTP 接口、WebSocket 接入和运行时关闭流程组合起来 |

只在单个进程内维护连接时，可以先使用 core 和 Axum 集成。需要多节点路由时，再接入 adapter 中的基础设施组件。

# 3、先建立第一条连接

## 3.1、运行仓库中的示例

先使用项目自带示例，可以把服务启动、浏览器连接和服务端推送连成一个完整流程。

```shell
git clone --branch develop https://github.com/Zany2/rust-wing.git
cd rust-wing
```

如需复现本文对应的版本，可在仓库内切到源码快照。

```shell
git checkout d2f691b85ae479469484fc1943e75533a39cb0a7
```

项目使用 Rust 2024 edition。下面以 Windows PowerShell 为例，给示例的发送与诊断接口设置一个本地演示用凭据，然后启动服务。

```powershell
$env:RUST_WING_SEND_API_KEY = 'local-demo-key'
cargo run -p rust-wing-example
```

示例默认监听 `127.0.0.1:3000`。启动后，在另一个 PowerShell 窗口检查它是否已经准备好接收连接。

```powershell
$headers = @{ 'x-api-key' = 'local-demo-key' }
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/health/ready' -Headers $headers
```

这里使用的是 `send_api_router` 提供的就绪接口。示例另有 `/health` 信息接口，用于查看连接数等信息。部署系统判断是否可以向节点分配新连接时，应使用 `/health/ready`。

## 3.2、从浏览器连接

在浏览器中打开 `http://127.0.0.1:3000/`，进入开发者工具的 Console，执行下面的代码。

```javascript
const ws = new WebSocket('ws://127.0.0.1:3000/ws?user=alice&client=browser');
let heartbeatTimer;

ws.addEventListener('open', () => {
  console.log('长连接已建立');
  ws.send('hello RustWing');

  // 对应示例的默认 30 秒心跳间隔。
  heartbeatTimer = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'heartbeat',
        event: 'client_report',
        data: { client_time: Date.now() }
      }));
    }
  }, 30_000);
});

ws.addEventListener('message', event => {
  console.log('收到服务端消息', event.data);
});

ws.addEventListener('close', event => {
  clearInterval(heartbeatTimer);
  console.log('长连接已关闭', event.code, event.reason);
});

ws.addEventListener('error', event => {
  console.error('连接发生错误', event);
});
```

连接成功后，示例的 `EchoMessageHandler` 会将 `hello RustWing` 包装成 `echo` 事件，再通过当前 Session 的出站队列发回浏览器。之后浏览器会持续收到心跳确认。

这个示例从 query 或 `x-user-id` 请求头读取用户标识，适合本地学习。对外接入时，需要将示例认证器替换为真实的登录凭证校验，认证成功后再生成可信的用户身份。[示例入口源码](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/rust-wing-example/src/main.rs)。

# 4、建立连接时，先确定它属于谁

## 4.1、Identity 与 Session

应用认证完成后，通过 `Identity` 告诉 RustWing 连接属于哪个用户、哪个客户端，以及哪个连接体系。

```rust
use rust_wing_core::Identity;

let identity = Identity::default_connection("alice")
    .with_client("browser");
```

这些标识分别解决不同的定位问题。

| 标识 | 含义 | 示例 |
| --- | --- | --- |
| `ConnectionType` | 区分不同的连接体系 | `default`、`admin`、`game` |
| `UserId` | 连接所属的用户 | `alice` |
| `ClientId` | 应用定义的客户端槽位 | `browser`、`mobile` |
| `SessionId` | 某次连接对应的精确会话 | 由框架生成的会话标识 |
| `NodeId` | 持有连接的服务节点 | `node-a` |

`ClientId` 的取值由应用定义。若希望两个浏览器窗口分别在线，需要结合连接策略决定它们应使用同一个客户端标识，还是不同的标识。

## 4.2、同一个用户再次连接会怎样

RustWing 提供三种连接策略。

| 策略 | 会话共存规则 |
| --- | --- |
| `UniqueUser` | 同一连接体系内，每个用户保留一个活跃会话 |
| `UniqueClient` | 同一连接体系内，每个用户与客户端组合保留一个活跃会话 |
| `MultiSession` | 允许相同用户、相同客户端同时存在多个会话 |

框架默认使用 `UniqueClient`。用户 `alice` 的 `browser` 连接可以与 `mobile` 连接共存，同一个客户端槽位再次连接时会触发替换策略。连接体系之间分别隔离。

项目自带示例显式使用了 `MultiSession`，便于打开多个窗口观察消息投递。阅读示例结果时，需要把它与框架默认配置区分开。

在自己的应用中，可以为不同连接体系设置不同策略。

```rust
use rust_wing_core::{ConnectionPolicy, RustWing, RustWingConfig};

let config = RustWingConfig::default()
    .with_default_connection_policy(ConnectionPolicy::UniqueClient)
    .with_connection_policy("game", ConnectionPolicy::MultiSession);

let wing = RustWing::from_config(config).await?;
```

这段代码适合放在应用的异步初始化流程中，所在函数需要返回能够接收 RustWing 错误的 `Result`。

## 4.3、认证应发生在升级之前

Axum 集成提供 `AxumAuthenticator` 与 `upgrade_with_auth`，应用可以在升级前读取请求头、Cookie 或其他凭据，并调用自己的认证服务。Go、Java 等已有业务服务也可以承担凭证校验。

认证成功后返回 `Identity`，认证失败则返回 HTTP 错误。认证成功后还会检查运行时就绪状态，已知未就绪时返回 HTTP 503。若状态在升级前后发生变化，已升级的连接可能收到 Close 1013，提示客户端稍后重试。

需要限制来源时，可通过 `AxumAuthPolicy` 设置 Origin 允许列表和认证期限。客户端能否连接、能向哪个用户发消息，以及收到的数据是否合法，仍需在各自的业务入口执行相应检查。[认证与接入说明](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/docs/authentication.md)。

# 5、连接建立后，如何持续保持活跃

用户关闭页面、切换网络或设备休眠后，服务端需要及时发现连接变化。RustWing 通过心跳、活跃状态和后台维护任务管理连接存活。

Axum 集成识别的应用层心跳使用 JSON 文本帧。

```json
{
  "type": "heartbeat",
  "event": "client_report",
  "data": {
    "client_time": 1716000000000
  }
}
```

服务端返回 `heartbeat_ack`，其中包含客户端时间戳、服务端心跳时间，以及配置的心跳间隔和超时时间。客户端可以据此调整保活定时器。

当前默认配置如下。

| 配置 | 默认值 |
| --- | --- |
| `heartbeat_interval` | 30 秒 |
| `heartbeat_timeout` | 90 秒 |
| `maintenance.interval` | 15 秒 |
| `maintenance.probe_timeout` | 10 秒 |

维护任务分批扫描会话，执行存活探测和失活回收。因此，90 秒描述的是失活判断相关的配置窗口，实际清理时刻还取决于扫描、探测和任务调度。

浏览器客户端通过上面的 JSON 消息参与应用层心跳。项目的 Axum 传输层也处理 WebSocket 控制帧。排查连接中断时，需要同时核对客户端心跳、服务端配置和代理的空闲超时。

# 6、消息如何找到这条连接

## 6.1、从业务服务向用户推送

保持浏览器中的 `alice` 连接在线，在第二个 PowerShell 窗口调用示例的 HTTP 发送接口。

```powershell
$headers = @{ 'x-api-key' = 'local-demo-key' }
$body = @{
    user_id = 'alice'
    message = 'hello from server'
} | ConvertTo-Json

Invoke-RestMethod `
    -Method Post `
    -Uri 'http://127.0.0.1:3000/send/user' `
    -Headers $headers `
    -ContentType 'application/json; charset=utf-8' `
    -Body $body
```

浏览器会收到一条包含 `hello from server` 的文本消息。HTTP 发送接口会将请求中的 `message` 作为文本帧投递，业务方也可以在该字符串中使用自己约定的 JSON 消息结构。

发送与诊断接口由同一保护器保护。本地示例中的 `local-demo-key` 用于演示调用过程，实际接入应从服务配置读取独立凭据，并按内部管理接口的访问范围部署。

## 6.2、按不同粒度定位连接

Rust 应用内部可以直接使用 core 提供的发送 API。

| 方法 | 目标范围 |
| --- | --- |
| `send_to_user` | 默认连接体系内，某个用户的全部活跃会话 |
| `send_to_client` | 默认连接体系内，某个用户的指定客户端槽位 |
| `send_to_session` | 一条精确的本地或远端会话 |
| `send_to_user_in` | 指定连接体系内，某个用户的全部活跃会话 |
| `broadcast` | 默认连接体系内的集群广播 |
| `broadcast_in` | 指定连接体系内的集群广播 |
| `broadcast_all` | 所有连接体系的集群广播 |
| `broadcast_local` | 当前节点的本地广播 |

例如，在已有 `wing` 管理器的异步业务函数中，可以构造结构化事件并发送给用户。

```rust
use rust_wing_core::WsMessage;
use serde_json::json;

let frame = WsMessage::event(
    "notification",
    json!({ "text": "你有一条新消息" }),
)?
.to_text_frame()?;

let report = wing.send_to_user("alice", frame).await?;
```

当一个用户有多条连接时，目标选择与连接策略共同决定最终的接收范围。只想通知当前页面，可以使用当前 Session。希望通知用户所有设备，可以按用户投递。

## 6.3、如何理解发送结果

发送结果中的 `local_sessions` 表示接受消息的本地会话数量，`remote_nodes` 和 `remote_failures` 用于报告远端节点投递相关的进展与失败。

消息从业务调用到客户端处理，会经过多个阶段。

```text
业务调用 → 本地队列 / 远端节点发布 → 网络写出 → 客户端接收 → 客户端业务处理
```

应用需要确认最后一个阶段时，应设计业务消息 ID、客户端 ACK、去重和必要的补拉机制。

还有一种情况需要处理。本地已经有会话接受消息，但后续在线状态查询失败时，core 可能返回 `PartialDelivery`，其中保留已完成的投递报告。业务方重试时应结合这个结果及消息 ID，避免让已接收的客户端重复处理。远端目标已经发现后的发布失败，也应检查报告中的失败数量。[发送语义说明](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/README_zh.md#外部发送接口)。

# 7、长连接数量增加后，如何控制资源

长连接会持续占用会话状态、发送队列和网络资源。客户端消费速度较慢时，还会积压待发送消息。

RustWing 为每个会话使用有界出站队列，并通过 `ResourceLimits` 限制连接接入、消息大小和入站流量。

| 配置 | 当前默认值 | 作用范围 |
| --- | --- | --- |
| `max_connections` | 10,000 | 每个管理器的未关闭会话与接入预留槽位 |
| `max_concurrent_admissions` | 128 | 正在进行的接入操作 |
| `max_message_bytes` | 64 KiB | 单条入站、出站消息负载 |
| `max_queue_bytes` | 4 MiB | 每个会话的出站排队负载预算 |
| `write_queue_capacity` | 64 | 每个会话请求的出站队列槽位数 |
| `inbound_messages_per_second` | 120 | 每连接的消息令牌容量及每秒补充量 |
| `inbound_bytes_per_second` | 1 MiB | 每连接的字节令牌容量及每秒补充量 |

实际队列容量还受消息与队列字节预算共同约束。

```text
实际槽位数 = min(write_queue_capacity, max_queue_bytes / max_message_bytes)
```

这些预算限制的是排队负载，计算内存时还要考虑数据结构、正在写出的帧、TLS 和网络缓冲等开销。

直接调用 `Session::enqueue` 时，队列满会返回 `QueueFull`。管理器的投递流程会处理入队失败，并对队列满的会话记录相应断开原因。业务层仍需结合消息性质决定如何补偿，例如重连后重新读取当前状态。

**10,000 是默认接入策略上限，实际承载能力需要在目标环境测量。** 消息大小、广播比例、客户端消费速度、TLS、CPU 和网络条件，都会影响容量。项目提供了真实 WebSocket 的 `capacity` 示例及测量说明，接入时可据此建立自己的基线。[资源限制源码](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/rust-wing-core/src/config/limits.rs)、[性能与容量说明](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/docs/performance.md)。

# 8、连接分布到多台机器后，消息怎么走

假设 `alice` 的连接建立在节点 B，而发送请求进入节点 A。节点 A 需要先发现目标连接所在的位置，再把消息交给节点 B，由 B 写入真正的 WebSocket。

```text
业务服务
   ↓ 发送给 alice
节点 A
   ├─ 查询 Presence，发现 alice 在节点 B
   └─ 通过节点消息通道发布
                    ↓
                 节点 B
                    ↓ 本地会话出站队列
                 alice 的 WebSocket
```

RustWing 把这项工作拆成两部分。

| 组件 | 职责 |
| --- | --- |
| 在线状态存储 Presence | 保存有效会话与节点的路由关系 |
| 节点发布与订阅通道 | 在节点之间传递消息 |

当前 adapter 可以按需启用 Redis、NATS 和 Kafka 能力。路由存储与节点通道可以组合，例如 Redis 保存在线路由、NATS 传递节点消息。Kafka 的原生适配需要非 Windows 目标，并有节点 Topic 和消费就绪方面的要求，接入前应阅读对应说明。

使用 Redis 路由和 Redis 节点通道时，可以先使用项目提供的托管运行时。在包含 Redis adapter feature 的异步应用中，初始化代码如下。

```rust
use rust_wing_adapter::redis_rust_wing_from_config;
use rust_wing_core::RustWingConfig;

let runtime = redis_rust_wing_from_config(
    RustWingConfig::default().with_node_id("node-a"),
    "redis://127.0.0.1:6379",
)
.await?;

let wing = runtime.wing_clone();
// 将 wing 注入 Axum 状态，供 WebSocket 和发送接口使用。
```

该构造过程会准备 Redis 在线状态、发布器和当前节点的订阅任务。应用应保留 `runtime`，在退出阶段通过它关闭整个托管运行时。

每个活跃节点需要唯一的 `NodeId`。框架使用短期节点租约，并持续续期。已被其他活跃实例占用的节点标识会导致启动失败。租约续期和订阅器状态也会影响运行时是否接受新连接。

扩展时，建议先完成双节点的连接、远端投递、节点退出及重连验证，再逐步增加规模。[集群路由说明](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/README_zh.md#集群路由)。

# 9、线上如何观察这些连接

长连接运行一段时间后，需要能回答几个具体问题。当前有多少连接，节点还能否接收新连接，是否出现慢客户端，以及在线路由有没有等待清理的积压。

RustWing 提供本地统计、运行时健康快照、Prometheus 指标及结构化 tracing 事件。

| 接口 | 主要用途 |
| --- | --- |
| `/health/live` | 检查 HTTP 服务是否仍可响应 |
| `/health/ready` | 根据核心运行时和最近报告的依赖状态判断是否允许接入 |
| `/stats/local` | 读取本地统计快照 |
| `/stats` | 获取包含实时集群查询的统计 |
| `/metrics` | 导出本地 Prometheus 指标和健康状态 |

这些接口由发送与诊断 router 提供，并沿用其保护器。前文给示例设置 API key 后，调用时需要携带 `x-api-key`。

```powershell
$headers = @{ 'x-api-key' = 'local-demo-key' }
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/stats/local' -Headers $headers
Invoke-WebRequest -Uri 'http://127.0.0.1:3000/metrics' -Headers $headers
```

排查时可以关注当前连接数、因出站队列满而断开的会话数、待清理 Presence 路由数，以及订阅器和节点租约状态。本地统计适合在外部组件故障时继续观察节点，`/stats` 的实时集群查询则可能随后端故障返回错误。[可观测性说明](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/docs/observability.md)。

# 10、最后一步，正确关闭长连接

客户端正常退出时可以主动关闭连接。

```javascript
ws.close(1000, 'leave');
```

服务端更新或退出时，则需要同时处理新连接入口、已有会话和集群资源。RustWing 提供以下运行阶段。

| 状态 | 新连接 | 已有连接 |
| --- | --- | --- |
| `Running` | 满足接入条件时允许连接 | 正常收发 |
| `Draining` | 拒绝新接入 | 继续处理，等待入口摘流传播 |
| `Stopping` | 拒绝新接入 | 通知关闭并清理资源 |
| `Stopped` | 拒绝新接入 | 已完成关闭 |

`start_draining()` 会使管理器进入摘流阶段，部署系统随后需要停止向该节点分配新连接。等待适合当前环境的传播窗口后，再执行关闭。

本地 core 运行时可以在应用的退出处理函数中调用下面的方法。

```rust
wing.start_draining();
// 在此等待部署环境的摘流传播窗口。
wing.shutdown().await?;
```

使用前文的 Redis 托管运行时时，退出流程应通过持有的运行时对象完成。

```rust
wing.start_draining();
// 在此等待部署环境的摘流传播窗口。
runtime.shutdown().await?;
```

框架在关闭过程中处理会话注销、传输任务退出和路由清理。关闭失败或超时需要由应用记录并处理。客户端则应在连接关闭后按业务需要执行重连、重新认证和状态恢复。

项目示例使用 5 秒摘流传播窗口、25 秒运行时关闭外层预算和 5 秒 HTTP 退出等待预算。部署时，需要为进程终止期限留出相应余量。示例默认绑定本机回环地址，容器化部署还需配置适合实际网络的监听地址，并为 WSS 入口转发 WebSocket 升级头。[部署与滚动更新说明](https://github.com/Zany2/rust-wing/blob/d2f691b85ae479469484fc1943e75533a39cb0a7/docs/deployment.md)。

# 11、从哪里继续阅读源码

理解完整生命周期后，可以按问题选择源码入口。

| 想了解的问题 | 源码位置 |
| --- | --- |
| 身份、会话和队列如何表示 | `rust-wing-core/src/identity.rs`、`session.rs` |
| 消息怎样定位并投递 | `rust-wing-core/src/manager/delivery.rs` |
| 心跳与后台维护如何工作 | `rust-wing-core/src/protocol.rs`、`manager/maintenance.rs` |
| WebSocket 实际如何收发和退出 | `rust-wing-axum/src/websocket.rs` |
| 认证和 HTTP 推送如何接入 | `rust-wing-axum/src/auth.rs`、`send_api/` |
| 在线路由与节点通道怎样组合 | `rust-wing-adapter/src/presence.rs`、`publisher.rs`、`subscriber.rs`、`runtime.rs` |
| 完整应用如何组装 | `rust-wing-example/src/main.rs` |

本文的操作示例依据仓库代码整理，未在撰文过程中启动服务或执行压力测试。实际接入后，可以先验证一条连接的建立、保活、收发和关闭，再扩展到多客户端及多节点。

**本文会随着 RustWing 框架的更新持续更新，补充新的长连接管理能力、接入示例和使用注意事项，并同步维护文章中的配置与 API 用法。**
