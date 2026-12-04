# Worker 注册表设计：PG worker registry 替代静态分片 map

> 状态：**已实施**（v1 评审后修订：Rendezvous 哈希、instance_id 防冒用、
> draining 三段式停机、LISTEN/NOTIFY 加速收敛、成员变化观测、尸体行保洁）。
> 实施于 migration 21 + `src/tenants/worker-registry.ts` + `durable-tenant-router.ts`
> 改造 + `server.ts` 接线；单测 `worker-registry.test.ts`、集成测试
> `worker-registry.integration.test.ts`（临时 ParadeDB，7 项）通过，
> 跨 worker 回归套件 `durable-sharding.integration.test.ts`（4 项）通过。
> 背景文档：[MULTI_USER_DURABLE.md](./MULTI_USER_DURABLE.md) 第 6 节。

## 1. 目标与动机

当前多 worker 部署的成员关系是启动时写死的环境变量（`INNO_DURABLE_SHARD_URLS` /
`INNO_DURABLE_SHARD_URL_TEMPLATE`）：

- 扩缩容必须手工同步修改**所有** worker 的配置并滚动重启；
- 新副本不在 map 里会直接拒绝启动；已缩掉的副本残留在 map 里会导致哈希结果错误；
- k8s 之外（compose、裸 VM）没有 DNS 模板可借用时，成员管理完全是人工操作。

本方案把成员关系从静态配置改为 PostgreSQL 中的一张注册表：worker 启动自注册、
心跳续租、优雅停机先摘牌排水再注销、死亡后租约过期自动剔除，从而支持动态副本。

### 关键前提（为什么这个方案足够小）

现有系统**已经把 worker 当作动态实体**：

- `ds_metadata.owner_worker` / `last_worker` 是字符串 ID，session 路由 hint 本来就
  可能指向一个已死的 worker，转发路径已有不可达回退逻辑；
- 单 owner 正确性由 per-session advisory lock + epoch fencing 保证，与成员如何
  发现无关；
- 跨 worker 接管（lease 过期 / SIGKILL / SIGSTOP 恢复）已存在且有集成测试覆盖；
- hint 优先于哈希：只要旧 worker 仍在成员表中，已开的 session 继续粘着它。
  租户级请求（session 列表、配置）是 PG 读，落到哪个 worker 都一样。

静态 map 实际只提供两样东西：**哈希成员列表**与 **shard_id → endpoint 地址解析**。
注册表只替换这两样，路由与恢复语义一行不动。

### 为什么放在 PostgreSQL

- PG 已是系统单点硬依赖：注册表放 PG **不引入任何新故障域**——PG 挂了静态
  map 方案也好不了；PG 活着，成员关系就是事务一致的；
- 租约时间戳用 DB 的 `now()`，天然消掉多节点时钟偏移；
- `LISTEN/NOTIFY` 提供现成的成员变更推送通道（见 §4）。

## 2. 数据表（migration 21）

```sql
CREATE TABLE worker_registry (
    worker_id         text PRIMARY KEY,
    instance_id       uuid NOT NULL,           -- 进程每次启动生成，防身份冒用
    endpoint          text NOT NULL,           -- http(s) origin，无 path/凭证/查询串
    state             text NOT NULL DEFAULT 'active'
                      CHECK (state IN ('active','draining')),
    started_at        timestamptz NOT NULL DEFAULT now(),
    last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
    lease_expires_at  timestamptz NOT NULL
);
```

- 不挂外键：worker 是临时实体，行随时可删。
- `endpoint` 校验规则沿用现有 `shardTargetOrigin`：仅 http/https origin，禁止
  用户名密码、path、query、fragment。
- `state = 'draining'`：不参与哈希分配（不领新租户），但 endpoint 仍被解析——
  优雅停机期间 in-flight 的转发请求照常送达。哈希成员 = `state='active' AND
  lease 未过期`；地址解析 = `lease 未过期`（含 draining）。
- `instance_id` 防身份冒用：滚动更新中新旧 Pod 同名并存、或运维配重
  `INNO_DURABLE_SHARD_ID` 时，后注册的不同 instance 不得静默覆盖活跃行（见 §3）。

## 3. 新模块 `src/tenants/worker-registry.ts`

```ts
export interface WorkerRegistryOptions {
    workerId: string;
    endpoint: string;            // 已校验的 origin
    instanceId?: string;         // 缺省启动时 uuidv4
    heartbeatMs?: number;        // 默认 5000，INNO_WORKER_HEARTBEAT_MS 覆盖
    leaseTtlMs?: number;         // 默认 15000，INNO_WORKER_LEASE_TTL_MS 覆盖
    now?: () => Date;            // 测试注入
}

export class WorkerRegistry {
    constructor(pool: Pool, options: WorkerRegistryOptions);

    /** 注册自己（含 instance_id 冲突检查）并启动心跳 + LISTEN 订阅。 */
    async start(): Promise<void>;

    /** draining → 等 in-flight 收尾窗口 → DELETE 行。幂等；PG 不可达只记日志。 */
    async stop(drainDeadlineMs?: number): Promise<void>;

    /** lease 未过期成员：{ worker_id → { endpoint, state } }。 */
    async listMembers(): Promise<Record<string, { endpoint: string; state: "active" | "draining" }>>;
}
```

### 注册与心跳语义

- **注册**：`INSERT ... ON CONFLICT (worker_id) DO UPDATE` 带保护条件——
  冲突行若 `instance_id` 不同且 lease 未过期，说明有活跃同名 worker：
  记 error 并仍完成 upsert（宁可用 fencing 兜底也不阻塞启动），同时在
  `NOTIFY worker_registry` 广播成员变更；
- **心跳**：`UPDATE ... SET last_heartbeat_at=now(), lease_expires_at=now()+ttl
  WHERE worker_id=$1 AND instance_id=$2`。返回行数为 0 说明自己的行被删/被
  冒用覆盖 → error 日志 + 立即重新注册（自愈）；连续心跳失败只记 warn，
  **不重试风暴、不自杀**——持有的 session 有 advisory lock 保护，最差情况
  是别的 worker 暂时不再向它转发；
- `leaseTtlMs` 默认 15000、`heartbeatMs` 默认 5000：连续两次心跳失败才过期，
  容忍单次 PG 抖动；
- **保洁**：心跳时以小概率（或注册时固定一次）执行
  `DELETE FROM worker_registry WHERE lease_expires_at < now() - interval '1 hour'`，
  防止尸体行积累。

### 缓存 resolver

```ts
export class WorkerTargetResolver {
    constructor(registry: WorkerRegistry, cacheTtlMs?: number);  // 默认 3000
    /** 缓存新鲜直接返回；过期时 await listMembers 刷新；
     *  PG 失败返回最后成功快照（stale-if-error），无快照则抛错。 */
    async getMembers(): Promise<Readonly<Record<string, { endpoint: string; state: "active" | "draining" }>>>;
}
```

- 每次刷新 diff 成员列表，`logger.info` 打 join/leave/drain 事件；
- `setGauge("inno_workers_active", n)`——接入现有 `utils/metrics.ts`。

## 4. 成员变更加速：LISTEN/NOTIFY（叠加层，非替代）

- worker 注册、drain、注销时对 `worker_registry` channel `NOTIFY`；
- 每个 worker 用一条常驻连接 `LISTEN`，收到事件立即失效 resolver 缓存重拉；
- 收敛速度从"最坏 ~TTL(3s) + lease(15s)"降到亚秒级；
- NOTIFY 丢失无害：TTL 轮询兜底，语义完全不变，只是更快。

## 5. 哈希算法：Rendezvous（最高随机权值）

静态 map 时代用 `sha256 % N` 是合理的——成员永不变。动态成员下取模是错的
工具：N 变化时几乎全部租户重排。

改为 Rendezvous hashing：

```ts
export function selectDurableShard(tenantId: string, activeMembers: string[]): string {
    // shard = argmax_{w ∈ activeMembers} sha256(`tenant\0${tenantId}\0${w}`)
}
```

- 成员增加时仅 ~1/N 租户迁移；成员减少时只有死者名下的租户迁移——
  这正是动态副本需要的性质；
- 纯函数 ~10 行，无状态、无需存桶映射；
- **静态模式同步切换**为同一算法，保持两种模式只有成员来源不同。
  升级影响：存量部署哈希结果与旧取模不同 → 部分租户换 owner → 由现有
  hint + lease 接管逻辑消化（hint 优先，活着的 worker 继续服务自己的
  session；租户级请求是 PG 读不受影响）。升级说明中写明。

## 6. Router 改造（`src/tenants/durable-tenant-router.ts`）

核心改动：`targets` 常量 → 异步成员解析。

```ts
export interface DurableShardConfig {
    localShardId: string;
    /** active 成员（哈希用）与全部未过期成员（地址解析用）合并返回。 */
    getMembers(): Promise<WorkerMemberSet>;
}

interface WorkerMemberSet {
    /** state='active' 且 lease 未过期：参与哈希。 */
    active: Readonly<Record<string, string>>;      // worker_id → endpoint
    /** lease 未过期（含 draining）：endpoint 可解析，hint/转发可用。 */
    endpoints: Readonly<Record<string, string>>;
}
```

- **静态模式**：`getMembers` 返回固定 map（active = endpoints = 原 targets），
  行为与现状一致；
- **注册表模式**：委托 `WorkerTargetResolver`，拆成两个视图；
- `forwardDurableTenantRequest` 主体逻辑不变：
  `getMembers()` → hint 的 owner/affinity 在 `endpoints` 里 → 跟随 hint；
  不在 → `selectDurableShard(tenant, active)`；本地命中直接服务；
  转发循环检测、`x-inno-durable-shard` 头、不可达回退照旧；
- `readDurableShardConfig` 拆两层：`resolveShardIdentity(env)`（worker id +
  模式判定，纯函数可单测）与构造 config 的工厂（注册表模式需要 pool，
  不能在模块顶层同步构造——见 §8 接线）。

### 模式判定与互斥

```
INNO_DURABLE_SHARD_REGISTRY=1     开关注册表模式
```

| 配置组合 | 行为 |
|---|---|
| 只配 `INNO_DURABLE_SHARD_URLS` / `URL_TEMPLATE` | 静态模式（现状，默认） |
| `REGISTRY=1` 且无 `URLS` | 注册表模式 |
| `REGISTRY=1` 且配了 `URLS` | 启动报错（互斥） |
| `REGISTRY=1` + `URL_TEMPLATE` | 合法：模板仅用于推导**自己的** endpoint |
| 什么都没配 | 不分片（单 worker，现状） |

worker id 解析复用现有逻辑：`INNO_DURABLE_SHARD_ID` → 回退 `HOSTNAME`；
注册表模式下两者皆空则启动报错。

## 7. 自身 endpoint 推导

优先级从高到低：

1. `INNO_WORKER_ENDPOINT` 显式指定；
2. `INNO_DURABLE_SHARD_URL_TEMPLATE` 用本地 worker id 展开——
   **k8s StatefulSet 现有配置零改动迁移**（去掉 `COUNT`/`IDS` 依赖，模板保留）；
3. 回退 `http://<hostname>:<port>` 并打 warn 日志。

回退的局限要写进文档：compose/裸 Docker 用户自定义网络里，容器间通常按
**容器名/网络别名**解析，而 `HOSTNAME` 是短容器 ID，不一定可被对端解析——
compose 动态副本场景应显式配 `INNO_WORKER_ENDPOINT`。k8s StatefulSet 不受
此限（Pod hostname 即 headless DNS 名）。

## 8. server.ts 接线

```
启动顺序:
  migrateTenantDatabase / auth.checkConnection
    → (注册表模式) new WorkerRegistry(pool, ...) → await registry.start()
    → server.listen()                    ← 不注册不接客

优雅停机 (createGracefulShutdownHandler.onClose 的第一步):
  await registry.stop()                  ← 三段式:
      SET state='draining'   + NOTIFY    (停止领新租户,endpoint 仍可解析)
      → drainDeadlineMs 窗口内等 in-flight 收尾(默认 0=不等,直接下一步)
      → DELETE 行 + NOTIFY
  ... 其余现有清理照旧
```

- 注册失败（PG 不可达/表不存在）→ 启动失败，快速暴露运维问题；
- `forwardDurableTenantRequest` 的两个调用点（cookie gate 内、bridge 回调）
  不需要改，config 对象形状对它们透明。

## 9. 关键语义（实施后进 MULTI_USER_DURABLE.md 第 6 节）

| 场景 | 行为 |
|---|---|
| 新 worker 启动 | 注册后经 NOTIFY/TTL 收敛进成员表；Rendezvous 下仅 ~1/N 租户迁移；活着的旧 owner 有 hint 保护，session 不被动迁移 |
| worker 宕机 | 心跳停止，≤ lease TTL(15s) 后从成员表消失；仅其名下租户迁移；session 由现有接管逻辑恢复 |
| 优雅停机 | `draining` 立刻停止领新租户但保留 endpoint 解析；drain 窗口后删行收敛 |
| 成员不一致窗口 | NOTIFY 丢失 + TTL 缓存 + 心跳滞后期间，worker 间短暂看到不同成员列表，同一租户可能暂时路由到不同目标 → **advisory lock + epoch fencing 兜底**，方案前提 |
| worker 自身心跳失败 | 只记日志不自杀；行被删/被冒用时自愈重注册；session 有 advisory lock 保护 |
| worker_id 被冒用 | 不同 instance_id 的注册冲突 → error 日志 + upsert 完成 + 广播变更；被覆盖方心跳发现行不是自己 → 重注册；最坏退化为两进程轮流写行，fencing 仍防双 owner，运维从日志可见 |
| PG 抖动 | resolver 返回旧快照（stale-if-error）；系统本来就半瘫，不引入新最坏情况 |

## 10. 测试计划

### 单元测试（无需 PG）

- endpoint 推导优先级与互斥校验（显式 / 模板 / 回退 / 缺 id 报错）；
- Rendezvous 哈希：成员增加时迁移比例 ≈1/N、成员减少时仅死者名下迁移、
  同一输入确定性；
- router：fake resolver 模拟成员增删、hint 指向 draining/缺席 worker 的回退
  行为、缓存过期重拉、stale-if-error。

### 集成测试（临时 PostgreSQL，走现有 `db/test-postgres.ts` 基建）

- 注册 → `listMembers` 立即可见；draining 行不进 active 视图但保留 endpoint；
- 心跳续租使 lease 不过期；停心跳后过期剔除；`stop()` 三段式后行消失；
- 同名不同 instance_id 的注册冲突路径；行被删后心跳自愈重注册；
- LISTEN/NOTIFY 收到事件后缓存失效（可用短 TTL 模拟也可真 LISTEN）；
- migration 21 在编号迁移 runner 中正确落库。

### 明确不新增

跨 worker e2e 转发测试不新增——转发链路本身没动，现有集成套件
（SIGKILL/SIGSTOP 接管、转发超时、lease 过期、epoch fencing）继续提供回归保护。

## 11. 文档同步（实施时）

- `docs/MULTI_USER_DURABLE.md` 第 6 节：注册表模式配置示例 + 第 9 节语义表；
- `docs/DURABLE_ROADMAP.md`："PG worker 注册表仅在 compose 需要动态副本时再做"
  一条标记为已完成；
- `.env.example` 与 `deploy/docker-compose.yml` 注释加新环境变量；
- 本文件状态从"设计待实施"改为实施记录。

## 12. 明确不做

- **虚拟桶 / 一致性哈希之外的再均衡**：Rendezvous 已把扩容迁移量降到 ~1/N，
  虚拟桶（固定桶数映射到 worker）能进一步支持加权/受控迁移，但当前规模
  下收益不明显，留作后续工作项；
- worker 自我降级/自杀、注册表驱动的容量调度、运维监控 API；
- 不改 `ds_metadata` 的 owner/affinity 语义——它们继续只做 routing hint，
  注册表不做权威所有权仲裁（权威永远是 advisory lock）。
