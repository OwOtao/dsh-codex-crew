# dsh-codex-crew

> DeepSeek Harness（DSH）插件：**拆解任务 → 委派 Codex CLI → 续接返工 → 主 manager 审核质量**。

把大目标拆成带依赖与可核验验收标准的小任务，逐个交给 [Codex CLI](https://developers.openai.com/codex/cli/) 在无头模式（`codex exec --json`）下执行；任务被打回返工或失败重试时，**续接同一个 Codex 会话**（`codex exec resume`）并自动带上 manager 的审核反馈；最后由主会话 manager 自己核验真实改动并逐条给出质量结论。未通过审核的任务不算完成。

- 当前版本：`0.1.0`
- 验证环境：DSH `0.3.0-rc.4`（Desktop 0.3 profile）· codex-cli `0.179.0` · Windows 11（Node 24）
- 零依赖、无构建步骤：插件目录就是可加载的 Node ESM 源码
- 维护友好：**只有 `src/compat.js` 接触 DSH 宿主 API**，其余全是纯 Node / 纯函数，升级时通常只改一个文件

---

## 它解决什么

| 阶段 | 工具 | 说明 |
| --- | --- | --- |
| 拆解 | `codex_plan` | 把目标写成任务板：每个任务有 `title`、自包含的 `brief`、可核验的 `acceptance[]` 和前置依赖 `deps[]`（DAG，检测环）。没有依赖的任务立即就绪；依赖全部验收通过后自动解锁下游。 |
| 委派 | `codex_dispatch` | 派发一个就绪任务给 Codex：`codex exec --json --skip-git-repo-check -C <cwd> -s <sandbox> -o <file> -`，任务文本走 stdin。阻塞到结束，返回交付报告、事件时间线、改动文件、git 证据。 |
| 续接 | `codex_dispatch`（同一任务再次调用） | 已有 `threadId` 时自动改为 `codex exec resume <threadId> --json … -`，保留 Codex 的会话上下文。返工（rework）会自动附上审核 feedback；也可用 `message` 追加指令。超时、取消、失败都保留 `threadId` 以便续接。 |
| 审核 | `codex_review` | 只对 `delivered`（已交付待审）的任务开放。manager 提交逐条 `criteria[{criterion, passed, evidence}]`、总分 `score`、总体 `summary` 与结论 `verdict`：`pass` / `rework` / `reject`。 |
| 查看 | `codex_status` | 只读看板：进度、各任务状态与下一步建议；传 `task_id` 看完整 brief、验收标准、每次 attempt 的事件时间线/用量/改动文件/证据、全部审核记录。 |
| 自检 | `codex_doctor` | 宿主能力报告 + Codex CLI 版本 + 数据目录/配置，供 DSH 升级后快速定位兼容问题。 |

另有可选的运行时提示（`systemPrompt.context`，order 210）：告诉 manager 何时使用以及必须遵守的闭环规则。关闭后工具描述本身仍然完整。

## 工作流

```
                  ┌──────────── codex_plan ────────────┐
                  │ goal + tasks[{brief, acceptance,   │
                  │            deps}]  校验 DAG 无环     │
                  └──────────────┬─────────────────────┘
                                 ▼
  pending ──依赖全部 accepted──▶ ready ──codex_dispatch(initial)──▶ running
                                 ▲                                     │
                                 │ exit 0                              ├─ 非 0 / turn.failed / 超时 / 取消
                                 ▼                                     ▼
                             delivered ◀──exit 0──────────────────  failed ──codex_dispatch(resume)──┐
                                 │                                     ▲                              │
                     manager 自己核验证据（读文件 / diff / 跑测试）         │ 重试                          │
                                 ▼                                     │                              │
                           codex_review ──rework──▶ rework ──codex_dispatch(resume + feedback)──────────┘
                                 │
                    ┌────────────┴────────────┐
                 pass                        reject
                    ▼                          ▼
                accepted                  rejected
        （解锁下游 pending→ready）     （下游保持阻塞）
```

**硬规则（插件强制）**

1. 只有 `ready` / `rework` / `failed` 的任务可以派发；`delivered` 必须先审核，`accepted` / `rejected` 不再执行。
2. 只有 `delivered` 的任务可以审核。`rework` / `reject` 必须给 `feedback`。
3. `criteria` 中任一条 `passed:false` 时不能给 `pass`（结论矛盾会被拒绝且不落库）。
4. 同一个任务板同一时间只允许一个 Codex 运行（避免并发写坏同一工作目录）。
5. 依赖未全部 `accepted` 的任务不能派发；前置任务被 `reject` 的下游会显示阻塞。
6. `codex_dispatch` 成功只代表"已交付待审"，**不会自动变成完成**；必须由 manager 调 `codex_review(pass)`。

## 安装

插件源码在 GitHub：[OwOtao/dsh-codex-crew](https://github.com/OwOtao/dsh-codex-crew)。任选一种方式：

1. **从 GitHub（推荐）**：`dsh plugin --profile <你的 profile> add github:OwOtao/dsh-codex-crew`
2. **插件管理页**：DSH → 设置 → **插件** → **添加插件** → 选择本地目录（先 `git clone https://github.com/OwOtao/dsh-codex-crew.git`）。
3. **plugin_manager 工具**：`action: install_bundle`，`target` 为插件目录的绝对路径。
4. **发布到 npm 后**：`dsh plugin --profile <你的 profile> add dsh-codex-crew`。

安装后 DSH 会向 profile 的 `cordis.patch.yml` 写入同名覆盖行（`id: codex-crew`），本地目录安装是链接（改动源码后对行执行一次 `set_plugin enabled:true` 触发重载即可，不必重装）。本插件是 **Host-only**：没有 Client 脚本、没有设置页，能力通过 5 个工具 + 一段运行时提示进入会话。

**前置条件**：本机安装并登录了 Codex CLI，且 `codex --version` 可执行。插件不搬运、不保存任何 Codex 凭据，完全沿用 `~/.codex` 的配置与登录态。

## 使用示例（对 DSH 主会话说）

> 用 codex_plan 把「给项目加一个 /health 接口并补测试」拆成任务，逐个用 Codex 执行；每个任务完成后先自己读改动、跑测试核验，再 codex_review。不达标的带反馈打回让它续接修改。

manager 的典型调用序列：

```jsonc
// 1) 拆解
codex_plan {
  "goal": "给项目加 /health 接口并补测试",
  "tasks": [
    { "id": "API", "title": "实现 /health 路由",
      "brief": "在 src/server.js 增加 GET /health，返回 {status:'ok'}；不要改其它路由。",
      "acceptance": ["GET /health 返回 200 且 body 为 {\"status\":\"ok\"}", "现有路由测试仍通过"] },
    { "id": "TEST", "title": "补 /health 的测试",
      "brief": "在 test/health.test.js 用现有测试框架覆盖 200 与 body。",
      "acceptance": ["npm test 全绿", "测试会因 /health 缺失而失败"], "deps": ["API"] }
  ]
}

// 2) 委派（返回 status=delivered、thread_id、final_message、events、changed_files、evidence…）
codex_dispatch { "task_id": "API" }

// 3) 自己读文件 / git diff / 跑测试后审核
codex_review {
  "task_id": "API", "verdict": "rework", "score": 70,
  "summary": "路由可用，但缺少异常路径处理",
  "criteria": [
    { "criterion": "GET /health 返回 200 且 body 正确", "passed": true, "evidence": "curl 实测 200" },
    { "criterion": "现有路由测试仍通过", "passed": false, "evidence": "npm test: 2 failed" }
  ],
  "feedback": "修复 /health 改动造成的两个失败用例，再跑 npm test 并贴出结果"
}

// 4) 再次派发同一任务：自动 resume 同一个 thread，并带上 feedback
codex_dispatch { "task_id": "API" }

// 5) 复审通过 → TEST 解锁为 ready，继续下一轮
codex_review { "task_id": "API", "verdict": "pass", "score": 95, "summary": "…", "criteria": [...] }
codex_status {}                       // 看板
codex_status { "task_id": "API" }    // 某任务完整时间线与审核记录
```

### manager 审核质量建议

插件只做结构校验（状态、必填、criteria 与 verdict 的一致性），**语义质量由 manager 负责**。建议每次 `codex_review` 前：

- 读 `codex_status(task_id)` 里最新 attempt 的 `events`（跑了哪些命令、退出码）、`changed_files`、`evidence`（`git status --short` / `git diff --stat` / 当前分支）。
- 亲自读改动文件或 diff，运行可运行的测试；不要只复述 `final_message`。
- 把任务的 `acceptance` 逐条映射进 `criteria`，`evidence` 写可复查的依据（文件:行、命令与结果），`score`（0–100）作为质量分留档。
- 无法验收时给**可执行**的 `feedback`：缺什么、在哪、怎么算通过。它会被原文续接给 Codex。

## 配置

全部有默认值。要覆盖时，在 **profile 的** `cordis.patch.yml` 里给 `codex-crew` 行加 `config:`（不是改插件包里的文件）：

```yaml
- id: codex-crew
  config:
    codexPath: codex            # 或绝对路径，如 C:\Users\me\AppData\Roaming\npm\codex.cmd
    model: ""                   # 可选：-m <model>；空 = 用 Codex 自己的默认模型
    sandbox: workspace-write    # read-only | workspace-write | danger-full-access（仅新会话）
    idleTimeoutMinutes: 10      # 连续无 stdout/stderr 输出的上限 → 杀进程树（可续接）
    maxDurationMinutes: 120     # 单次运行总时长上限 → 杀进程树（可续接）
    maxEvents: 120              # 每个 attempt 保留的时间线条数
    cwd: ""                     # 强制 Codex 工作目录；空 = 当前会话工作目录
    dataDir: ""                 # 任务板 JSON 目录；空 = $DSH_HOME/codex-crew
    guidance: true              # 是否注入运行时流程提示
```

无效值不会让插件崩溃：越界数字被夹紧，非法 `sandbox` 等回退默认值。

## 数据与状态

- 任务板：`<dataDir>/missions/<mission_id>.json`（默认 `~/.dsh/codex-crew/missions/`，遵循 `DSH_HOME`）。原子写入（临时文件 + rename），一个任务板一个文件，人类可读。
- 任务板按 **DSH 会话隔离**：`sessionId` 来自工具调用上下文 `exec.agent.id`；未指定 `mission_id` 时操作当前会话最近更新的任务板；别的会话不能读/写。
- 每次 attempt 记录：`mode`（initial/resume）、退出码、`reason`、`error`、`summary`（Codex 最终消息）、`events` 时间线、`usage`、`changed_files`、`evidence`、`threadId`。
- `threadId` 在 Codex 一发出 `thread.started` 时就立即落盘，因此超时、取消甚至宿主崩溃后仍可续接。
- 宿主重启后遗留的 `running` 任务会被自动收敛为 `failed`（`reason: interrupted`），保留 `threadId` 可重派。
- 数据没有放进会话日志：它是插件自己的状态，不新增自定义 session event 类型（DSH 对未知事件类型有严格兼容规则）。

## 运行机制与边界（请先读）

- **Codex 看不到 DSH 会话**：一切必要上下文必须写进 `brief`。prompt 由插件拼装（目标、任务、验收标准、工作目录、执行约定），通过 stdin 传入，不经过命令行参数（不受长度与转义限制）。
- **流式解析容错**：`--json` 每行一个 JSON；未知事件/未知 item 只计数不报错；`item.completed → agent_message` 取最终消息（并用 `-o <file>` 兜底）。非 0 退出、`turn.failed`、超时、取消才算失败；配置未知项之类的 `item.error` 只作为 `notices`，不误判失败。
- **超时语义**：`idleTimeoutMinutes` 是"连续无输出"保护，不判断语义进展；`maxDurationMinutes` 是单次硬上限。到时用 `taskkill /T /F`（Windows）或 `SIGTERM→SIGKILL`（POSIX）终止**进程树**。
- **取消**：DSH 的用户中止 / 会话关闭会 abort `exec.signal`，插件随之杀进程树并把任务记为 `failed(aborted)`。
- **"改动文件"只是线索**：`changed_files` 来自 Codex 的 `file_change` 事件，Codex 用 shell 命令写文件时可能为空（实测如此）；`evidence` 在没有 git 的目录里只有 `{vcs:'none'}`。所以审核必须以 manager 亲自读盘 / diff / 跑测试为准。
- **不设宿主 `timeoutMs`**：`codex_dispatch` 故意不声明工具级超时（DSH 的超时策略是"协作式"的，超时会替换成 TOOL_TIMEOUT 而丢掉结构化结果）；时长完全由上述两个配置控制。
- **resume 的限制来自 Codex CLI 本身**：`codex exec resume` 没有 `-C/-s` 参数，续接沿用原 thread 的工作目录与沙箱。因此一次任务全程必须使用同一 `mission.cwd`。
- **没有 worktree / 分支隔离**：所有任务共享 `mission.cwd`。这也是"同一任务板一次只跑一个"的原因；需要并行或隔离时可建多个任务板并指定不同 `cwd`。
- **审核是主 manager 的职责**：插件不会另外调用模型来"自动评审"；它负责把证据、验收标准、结论结构化并强制闭环。
- **不桥接 DSH 的技能/工具给 Codex**（与 `dsh-maestro-codex` 的主要差异，见下）。Codex 使用自己的工具、沙箱与 `~/.codex` 配置；`sandbox` 只对新会话生效。
- **安全**：Codex 会按 `sandbox` 配置在本机读写文件/执行命令（`workspace-write` 默认只能写工作目录；`danger-full-access` 风险自负）。任务板里会保存 Codex 的交付文本与环境证据，不要在其中写入密钥。

## 与 dsh-maestro-codex 的取舍

参考并借鉴了 [`GaoHu1997/dsh-maestro-codex`](https://github.com/GaoHu1997/dsh-maestro-codex) 的 CLI 子代理编排思路（`codex exec --json`、threadId 续接、连续无输出超时、`hostCapabilities` 式自检）。本插件刻意只做一条更窄的链路，换取更小的维护面：

| 维度 | dsh-maestro-codex | dsh-codex-crew（本插件） |
| --- | --- | --- |
| 执行器 | codex / claude / grok 三选一 + 内置子代理路由 | 只做 Codex CLI |
| 入口 | `dispatch_cli_task` 单工具 + 路由/门槛/模型注入 | 五个小工具组成 manager 闭环（plan/dispatch/review/status/doctor） |
| 任务结构 | 派发前临时评估难度 | 持久化任务板：DAG 依赖、可核验验收标准、逐次 attempt 与审核记录 |
| 质量把关 | 取回结果回填主会话 | `codex_review` 强制结论 + 逐条 evidence；未验收不算完成；rework 带 feedback 续接 |
| 桥接 DSH 能力 | 技能目录、宿主工具经 MCP 桥接；模型注入 | 不桥接，Codex 用自身配置与工具 |
| 界面 | 配置页、任务看板（依赖 better-sidebar）等大块 Client 代码 | 无 UI，纯 Host 工具；12 个源码文件 |
| DSH 耦合面 | 多服务 + 私有状态 + 原生 session 记录 | 4 个公开服务的 5 个成员 + 3 个 Cordis 原语，集中在 `src/compat.js` |
| 依赖/构建 | TypeScript + 打包 + 运行时依赖 | 零依赖、无构建，Node ESM 直接加载 |

## 维护与升级

> 目标：**DSH 新版本发布后，用最小阅读量判断"还能不能用、要改哪一行"**。详见 [UPGRADE.md](./UPGRADE.md)。

- `package.json` 的 `engines.dsh: "^0.3.0-rc.4"` 声明兼容的 DSH 区间（安装/激活时由 DSH 校验，不兼容会给出 `incompatible-version` 与 `runtimeVersion`）。
- **唯一适配层 `src/compat.js`**：顶部列出所用宿主 API 与验证版本，`HOST_SURFACE` 表描述每个服务的必需成员、用途与缺失影响；`probeHost` 只读探测。`scripts/selfcheck.mjs` 会强制检查"除 compat.js 外没有任何源码出现 `ctx.*`"。
- **可观测的降级**：`systemPrompt` / `sessions` / `workingDirectory` 任一缺失只会降级（不注入提示 / 退回 `process.cwd()`）；只有 `tools.register` 缺失才是硬不兼容，并在加载时给出明确中文报错。
- **自检**：会话里 `codex_doctor`，或命令行 `node scripts/selfcheck.mjs [--json]`（不需要 DSH 进程、不花 token，检查 manifest/patch/locale/icon/工具注册/边界/Codex CLI）。
- **测试**：`npm test`（单元 + 真实子进程的 runner 测试，不调用模型）；`$env:CODEX_CREW_E2E='1'; node --test --test-name-pattern "@e2e" test/e2e.codex.test.mjs`（真实 Codex，走完整 plan→dispatch→rework→resume→pass，会消耗少量 token）。
- **配置在 profile 覆盖层**，升级插件不会覆盖你的 `cordis.patch.yml`。
- **数据格式带 `schema: 1`**，读取时忽略未知字段、写入时保留未知字段，旧任务板跨版本可用。

## 目录结构

```
dsh-codex-crew/
├─ index.js                 # 入口：resolveConfig → createHostAdapter → createRuntime.mount()
├─ package.json             # manifest / engines.dsh / exports / files
├─ cordis.patch.yml         # insert 一行 id: codex-crew
├─ src/
│  ├─ compat.js             # ★ 唯一接触 DSH 的文件：HOST_SURFACE、probeHost、createHostAdapter
│  ├─ config.js             # 配置默认值/夹紧/数据目录
│  ├─ board.js              # 任务板状态机（纯函数）：校验、DAG、就绪、派发/审核门禁
│  ├─ store.js              # 每任务板一个 JSON，原子写
│  ├─ codex-runner.js       # argv、spawn、stdin、JSONL 分帧、超时、杀进程树、版本探测
│  ├─ codex-events.js       # Codex --json 事件归约（容错）
│  ├─ prompts.js            # 初始/续接 prompt 与运行时提示文本
│  └─ runtime.js            # 五个工具的定义与编排
├─ locale/{zh,en}.json      # 插件管理页标题/描述
├─ icon.svg                 # 36×36 原创图标
├─ scripts/selfcheck.mjs    # 离线自检
├─ test/                    # node:test 测试（不随包发布）
├─ README.md
└─ UPGRADE.md               # 升级维护手册
```

## 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 安装报 `incompatible-version` | `engines.dsh` 未覆盖当前 DSH；按 [UPGRADE.md](./UPGRADE.md) 验证并更新区间，不要申请版本豁免来绕过。 |
| `codex_dispatch` 返回 `ok:false, reason:"spawn-error"` | PATH 中找不到 codex，或 Windows 无法执行 `.cmd`；用 `codex_doctor` 看 `codex.error`，在配置里设 `codexPath` 绝对路径。 |
| `delivered` 后再次 `codex_dispatch` 被拒 | 正常门禁：先 `codex_review`；要改就 `rework`。 |
| 任务 `failed`，`error` 含"连续无输出"或"总时长上限" | 调大 `idleTimeoutMinutes` / `maxDurationMinutes`（provider 慢或长任务），然后再次 `codex_dispatch` 续接。 |
| 状态显示 `running` 但宿主已重启 | `codex_status` 时自动收敛为 `failed(interrupted)`，`threadId` 保留，重派即可续接。 |
| `codex_review` 报"结论矛盾" | `criteria` 里有 `passed:false` 却给了 `pass`；改 `verdict:"rework"` 并写 `feedback`。 |
| 需要重建任务板 | 换一个会话重新 `codex_plan`，或删除对应 `missions/<id>.json`。 |

## 许可

MIT（`icon.svg` 为本项目原创绘制）。
