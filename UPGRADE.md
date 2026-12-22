# 升级与维护手册（DSH 版本更新时读这一份）

本插件只依赖 **DSH 的公开 Host 服务**，并把所有耦合收敛在 [`src/compat.js`](./src/compat.js)。目标是：DSH 发布新版本后，用一次自检判断是否受影响，**通常只改 `src/compat.js` 与 `package.json` 的 `engines.dsh`**，其余代码不用动。

- 最近一次逐项验证：**DSH `0.3.0-rc.4`**（`cordis_inspect` 的 `Runtime.getVersion` 与 `Service.listService` 实读）、**codex-cli `0.179.0`**。
- 声明区间：`package.json → engines.dsh = "^0.3.0-rc.4"`。DSH 在安装/激活时只用它（或 peerDependencies）判断兼容，不满足会报 `incompatible-version` 并带上 `runtimeVersion` 与 `requirements`。

## 1. 先判断：这次 DSH 升级影响到我了吗？

按成本从低到高，做完一步再决定是否继续：

1. **看报错**。插件没有加载 / 工具没出现 / 调用报错，DSH 的插件页或日志会给出原因（`incompatible-version`、激活失败、`ctx.tools.register` 缺失…）。
2. **跑离线自检**（不需要 DSH 进程、不花 token）：

   ```powershell
   cd D:\DTest\lumio\plugin\dsh-codex-crew
   node scripts/selfcheck.mjs           # 或加 --json
   npm test                             # 单元 + 真实子进程 runner 测试（约 4 秒）
   ```

   它检查：manifest、patch、locale、icon、五个工具能否在"仿真 0.3.0-rc.4 形状的 ctx"上注册、**边界不变量**（`src/` 和根目录中除 `compat.js` 外不得出现 `ctx.*`）、以及 `codex --version`。
3. **在 DSH 里跑 `codex_doctor`**（任一 Agent 可调）。`host.status`：
   - `ok`：4 个服务 5 个成员都在 → 插件 API 层兼容，可直接用。
   - `degraded`：可选能力缺失（如 `systemPrompt.context` 改名）→ 核心功能仍可用，按 `host.services[].missing` 决定是否适配。
   - `incompatible`：`tools.register` 缺失 → 必须适配 `compat.js`，见第 3 节。
4. **真实验收**：在新会话里让 manager 走一遍 plan → dispatch → 读结果 → review（小任务即可），并跑一次真实 E2E：

   ```powershell
   $env:CODEX_CREW_E2E='1'
   node --test --test-name-pattern "@e2e" test/e2e.codex.test.mjs   # ~1–2 分钟、少量 token
   ```

### 版本不兼容时怎么处理

DSH 返回 `incompatible-version` 是**安装前的 SemVer 门禁**，不是插件 bug。步骤：

1. 按上面 2–4 节确认运行正常；
2. 把 `engines.dsh` 的下界改成**正在运行的确切版本**（含预发布后缀，例如运行时是 `0.4.0-rc.1` 就写 `^0.4.0-rc.1`；`^0.3.0-rc.4` 不覆盖 `0.4.x`）；
3. 同步更新 `src/compat.js` 的 `TESTED_DSH_VERSION` 与本文档"验证记录"；
4. 重新让 profile 组合（本地目录链接安装时，对 `codex-crew` 行执行一次 `set_plugin enabled: true` 即可重载；或重新 `install_bundle` / 重启 DSH），确认 `codex_doctor` 为 ok。

> 不要用 "版本豁免" 绕过：豁免只跳过检查，不会修复 API。

## 2. 宿主接口清单（唯一耦合面）

全部经 `cordis_inspect` 实读自 0.3.0-rc.4；`src/compat.js → HOST_SURFACE` 是同一份清单的机器可读版本。

| 服务 / 原语 | 用到的成员 | 用在哪里 | 缺失时的影响 | 兼容策略 |
| --- | --- | --- | --- | --- |
| `ctx.tools` | `register(tool) → disposer` | 注册 5 个工具 | **硬失败**：插件报明确中文错误 | 必需；`probeHost` 标 `incompatible` |
| `ctx.get(service)` | Cordis 原语 | 所有服务查找 | 全部降级 | 缺失成员由 `probeHost` 报 `missingCore` |
| `ctx.effect(fn)` | Cordis 生命周期 | 让注册随插件卸载自动释放 | 退化：直接 `ctx.on('dispose')` 兜底 | `ownEffect()` 双路径 |
| `ctx.on(event, fn)` | `'dispose'` | 卸载时 abort 运行中的 Codex | 不致命（进程随宿主退出） | `host.onDispose()` 可选 |
| `ctx.systemPrompt` | `context({name, order, text})` | 注入简短的 Codex Crew 工作流提示 | 不注入提示；工具描述仍完整 | 可选，try/catch + `status:'ok'|'degraded'` |
| `ctx.sessions` | `get(sessionId)` | 由 `exec.agent.id` 取会话对象，读 `header.cwd` | 退回 `process.cwd()` / 配置 `cwd` | 可选，try/catch |
| `ctx.workingDirectory` | `get(session)` | 优先用会话已提交的工作目录作为 Codex 的 cwd | 同上 | 可选，try/catch |

`ToolDefinition` 只用到字段：`name`、`description`、`parameters`（JSON Schema）、`output.{schema,render}`、`execute(args, exec)`（读 `exec.agent.id`、`exec.signal`）。`codex_dispatch` 故意**不设** `timeoutMs`；其余工具设为 15–30 秒。`ToolRunContext` 的其它成员均未依赖。

**不改的东西**：不注册自定义 session event 类型；不读宿主私有状态；不 `require` 任何 `@deepseek-ai/*` 包；不依赖 `@deepseek-ai/dsh-home-paths`（数据目录自己按 `DSH_HOME` / `~/.dsh` 解析）；不依赖任何 npm 运行时依赖。

### 什么时候要改 runtime 而不只是 compat？

| 变化 | 最小修改 |
| --- | --- |
| 可选服务成员改名/删除 | 只改 `compat.js`（`HOST_SURFACE` + 对应方法里换调用） |
| `ctx.get`/`effect`/`on` 语义或名字变了 | 只改 `compat.js` 的 `safeGet` / `ownEffect` / `onDispose` |
| `ToolDefinition` 字段改名（如 `output.schema`） | `compat.js → registerTool()` 里做形状适配/转译；工具定义保持内部形状 |
| `tools.register` 改名 | `compat.js → registerTool()` 换成员；`HOST_SURFACE.tools.members` 同步；必要时 `probeHost` 检查逻辑 |
| `systemPrompt.context` 换成 `section()` | `compat.js → registerGuidance()`（`section` 需要 `order:number`，用 `getSectionOrder` 或显式数字） |
| DSH 新增能力（例如官方 Codex subagent 服务） | 新能力先作为可选 `inject` 探测，不改变现有 5 个工具的契约 |

## 3. 适配步骤（改动 check-list）

1. 读 `cordis_inspect` 的 `Service.listService`（无参目录 + 具体服务契约；类型定义在 `referencedTypes`），或读安装目录里拥有该服务的包的 `README` 与 `src/`。
2. 打开 `src/compat.js`，对照 `HOST_SURFACE` 表逐个成员核对函数是否存在、签名是否一致。
3. 修改 `compat.js`（通常 1–20 行）；如有必要同步 `HOST_SURFACE` 的 `members` / `impact` 文案。
4. 更新 `TESTED_DSH_VERSION`、`package.json` 的 `engines.dsh`（下界=当前运行版本，保留 prerelease 后缀）、包 `version`（建议 patch 或 minor 升级）。
5. 跑 `npm test`、`node scripts/selfcheck.mjs`。若新增了 compat 行为，在 `test/config-compat.test.mjs` 用 `makeFakeCtx({ omit: [...] })` 增加"缺少该成员时的降级"断言。
6. 重新加载插件（`set_plugin {entryId:'include:codex-crew', enabled:true}` 触发 recompose；本地目录是链接安装，不需要重新 install）。
7. 实测：`codex_doctor` → 新会话 `codex_plan` → `codex_dispatch` → `codex_review`；再跑真实 E2E。
8. 更新本文末尾验证记录与 `README.md` 顶部"验证环境"。

## 4. Codex CLI 升级时

插件对 Codex 的契约只有三件事（在 `src/codex-runner.js` 顶部有记录）：

- 命令：`codex exec --json --skip-git-repo-check [-m model] -C <cwd> -s <sandbox> -o <file> -`（prompt 走 stdin）
- 续接：`codex exec resume --json --skip-git-repo-check [-m model] -o <file> <thread-id> -`（**没有** `-C/-s`，沿用原 thread）
- 事件：`thread.started.thread_id`、`item.completed.item`（`agent_message` / `command_execution` / `file_change` / `mcp_tool_call` / `web_search` / `error`）、`turn.completed.usage`、`turn.failed`。

升级 codex 后：

1. `codex --version` 与 `codex exec --help` / `codex exec resume --help`，确认上述参数仍在。
2. `codex_doctor` 看版本；`CODEX_CREW_E2E=1` 跑真实 E2E。
3. 若出现新事件类型：`src/codex-events.js` 的 `default` 分支会把它计入 `unknownTypes` 并保留为 `other` 时间线，不会崩溃；`snapshot` 测试里加一条样本即可。若某字段改名（如 `thread_id`），只改对应 `case` 并补测试。
4. 若要改 argv 形状：只改 `buildCodexArgs()`，`test/codex-runner.test.mjs` 有严格断言。不要改用命令行传 prompt。

## 5. 回归测试矩阵

| 层级 | 命令 | 覆盖 |
| --- | --- | --- |
| 纯函数 | `node --test test/board.test.mjs test/config-compat.test.mjs` | DAG/环检测、状态机全部分支、compliancy 探测、降级 |
| 真实子进程（假 codex 可执行文件） | `node --test test/codex-runner.test.mjs` | argv、300KB stdin、JSONL、非零退出、turn.failed、空闲超时、总时长、abort 杀进程树、缺可执行文件、版本探测 |
| 工具编排 | `node --test test/runtime.test.mjs` | 五工具注册、门禁、返工续接 prompt、持久化、重启恢复、会话隔离、doctor |
| 真实 Codex E2E | `$env:CODEX_CREW_E2E='1'; node --test --test-name-pattern "@e2e" test/e2e.codex.test.mjs` | 真 `codex exec` 建文件 → review rework → 真 `codex exec resume` 同一 thread 按反馈改文件 → pass |
| 包完整性 | `node scripts/selfcheck.mjs` | manifest / patch / locale / icon / 注册 / 适配层边界 |

## 6. 常见升级问题排查

| 现象 | 先看 | 处理 |
| --- | --- | --- |
| `incompatible-version`（装不上/不激活） | 返回的 `runtimeVersion` | 按第 1 节升级区间；先自检与 E2E，确认真的兼容 |
| 插件行显示 failed / 工具都没出现 | DSH 日志里的 `[codex-crew] failed to register …` | 多半 `tools.register` 形状变了；`compat.js → registerTool()` + `HOST_SURFACE.tools` |
| 工具在但没流程提示 | `codex_doctor.host.services[].missing` | `systemPrompt.context` 变了；改 `registerGuidance()`；只是降级，不影响功能 |
| cwd 变成 DSH 进程目录 | `sessions` / `workingDirectory` 的状态 | 这是有意的降级路径；在 profile 里设 `cwd:` 或修 `resolveCwd()` |
| 工具调用立刻报错 `ctx.tools.register ...` | `codex_doctor.host.status === 'incompatible'` | 同上适配 |
| `codex_dispatch` 报 spawn-error | `codex_doctor.codex` | 安装/登录 Codex，或配置 `codexPath`；Windows 需要能执行 `.cmd` |
| `codex exec resume` 报找不到 thread | `codex_status(task_id).task.threadId` | 检查 `~/.codex/sessions` 是否被清理；`--ephemeral` 未使用；必要时新建任务重跑 |
| 新 codex 输出不再被识别 | attempt 的 `events` 为空但 `exit_code:0`、有 stderr | 用 `codex exec --json` 手跑一条看事件形状，更新 `codex-events.js` 并加样本 |

## 7. 如何扩展（保持低成本）

- **加配置**：只在 `src/config.js` 加默认值与夹紧，在 `runtime.js` 读取；不要绕开 config 读环境变量。
- **加工具**：在 `runtime.js` 的 `tools` 数组加一个 `{name, description, parameters, output, execute}`；不要新增依赖 `ctx` 的代码。工具名以 `codex_` 开头，避免与内置冲突；注册是逐个 try/catch 的，一个失败不会拖垮其它。
- **新状态/门禁**：只改 `board.js` 的纯函数并给 `board.test.mjs` 加断言；不要在 `runtime.js` 里散落状态判断。
- **新数据字段**：递增 `mission.schema` 并写迁移读取（旧文件兼容读）；`store.js` 保留未知字段。
- **保持边界**：任何 `ctx.*` 访问都放进 `compat.js`；`selfcheck` 会失败提醒。

## 8. 验证记录

| 日期 | 插件 | DSH | codex-cli | 结果 |
| --- | --- | --- | --- | --- |
| 2026-12-22 | 0.1.0 | 0.3.0-rc.4 | 0.179.0 | `cordis_inspect` 实读服务契约；`npm test` 48 通过 / 1 跳过（opt-in E2E）；真实子进程 runner 测试通过（含 Windows `.cmd` 启动、空闲超时、总时长、abort 杀进程树）；真实 E2E 通过（plan → dispatch → rework → resume 同 thread → pass）；`plugin_manager install_bundle` 返回 `application:"applied"`，profile 为 Junction 链接；真实 DSH 子会话成功调用五个工具，`codex_doctor` → `host.status:"ok"`、4 个服务全 ok、codex 0.179.0、dataDir=`C:\Users\Admin\.dsh\codex-crew`；并在真实 DSH 子会话里完成一次实际 workflow：`codex_plan` → `codex_dispatch`（75 s，`delivered`，thread `01a29c16-…`，14 个事件，usage 已记录）→ 读盘核验 → `codex_review(pass, 100)` → `accepted`，任务板 JSON 正确落盘到 `~/.dsh/codex-crew/missions/`；插件管理页的渲染外观未做截图验证（locale/icon 仅结构校验） |

> 踩过的坑：DSH Desktop 的宿主进程不保证把 `DSH_HOME` 导出到自己的 `process.env`（shell 工具才有）。因此 `resolveDataDir` 依次尝试 `DSH_HOME` → `DSH_PROFILE_DIR` 上两级 → `~/.dsh`，并有回归断言固定结果为 `~/.dsh/codex-crew`，不能直接用 `os.homedir()` 当下限。
