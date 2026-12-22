/**
 * Prompt text: the runtime workflow hint and the self-contained task briefs
 * handed to Codex. Codex never sees the DSH conversation, so every delegated
 * prompt carries the goal, its acceptance criteria and the working rules.
 */

export const GUIDANCE_TEXT = [
  '[Codex Crew 任务编排] 本会话提供五个工具：codex_plan / codex_dispatch / codex_review / codex_status / codex_doctor。',
  '何时使用：当目标较大、可以拆成多个独立可验收的子任务，且使用 Codex CLI 编码或执行是合适选择时，按以下闭环推进：',
  '1) codex_plan：把目标拆成带依赖（deps）与可核验验收标准（acceptance）的任务；每个任务 brief 要自包含（Codex 看不到本会话）。',
  '2) codex_dispatch：一次只派发一个就绪任务，工具会阻塞到 Codex 结束并返回交付报告、事件摘要与改动文件。',
  '3) 审核证据：codex_review 之前，manager 必须自己核验实际产物（读改动文件 / git diff / 运行测试），不能只看 Codex 的自述。',
  '4) codex_review：逐条给出 acceptance 是否通过及证据，然后给 verdict：pass（验收通过，解锁下游任务）、rework（带具体 feedback 打回）、reject（放弃该任务）。',
  '5) rework 后用 codex_dispatch 再派发同一任务：自动续接同一个 Codex 会话（resume），并把审核反馈续送给它。',
  '硬规则：未通过 codex_review(pass) 的任务不算完成；不要绕过审核直接把任务说成已完成；codex_status 查看任务板和任务详情。',
].join('\n')

function criteriaList(task) {
  return task.acceptance.map((c, i) => `${i + 1}. ${c}`).join('\n')
}

/** Prompt for the first Codex run of a task. */
export function buildInitialPrompt({ mission, task }) {
  return [
    '# Codex 子任务（由 DSH 主会话 manager 通过 codex-crew 委派）',
    '',
    '你是被委派执行一个子任务的 Codex，看不到 DSH 主会话的上下文。下面的信息就是完整任务说明；不要向用户提问，直接在工作目录内完成任务并交付。',
    '',
    `## 总体目标\n${mission.goal}`,
    '',
    `## 你的任务 ${task.id}：${task.title}`,
    task.brief,
    '',
    '## 验收标准（manager 会逐条核验）',
    criteriaList(task),
    '',
    `## 工作目录\n${mission.cwd}`,
    '',
    '## 执行约定',
    '- 只修改完成本任务所必需的文件；遵循仓库已有约定，不要顺手重构无关代码。',
    '- 除非任务说明明确要求，不要执行 git commit / push、发布、删除或其它不可逆的远程操作。',
    '- 完成后在最后一条消息里给出简明交付报告：做了什么、改了哪些文件、如何验证（实际运行的命令与结果）、仍存在的问题或未完成项。',
    '- 不要只声称通过：实际运行可运行的检查；失败或无法运行的项目要如实写明。',
  ].join('\n')
}

/** Prompt for a resumed Codex run (rework feedback or retry after failure). */
export function buildResumePrompt({ mission, task, feedback = '', message = '', attemptNo = 2 }) {
  const asked = [
    feedback ? `## manager 的审核反馈（必须逐条处理）\n${feedback}` : '',
    message ? `## 本次补充指令\n${message}` : '',
  ].filter(Boolean)
  return [
    `# 续接 Codex 子任务 ${task.id}：${task.title}（第 ${attemptNo} 次执行）`,
    '',
    '你正在继续自己之前的 Codex 会话，请延续既有上下文与已做的工作，不要从头重做。',
    '',
    `## 总体目标\n${mission.goal}`,
    '',
    `## 本任务原始说明（节选标题与验收标准）\n${task.brief.length > 4000 ? `${task.brief.slice(0, 4000)}\n…（完整说明见会话开头）` : task.brief}`,
    '',
    '## 验收标准（manager 会逐条核验）',
    criteriaList(task),
    '',
    asked.length > 0 ? asked.join('\n\n') : '## 本次指示\n请继续完成尚未完成的部分，并交付最终结果。',
    '',
    '## 执行约定',
    '- 只修改与本任务相关的文件；除非明确要求，不要 git commit / push 或做不可逆操作。',
    '- 完成后用最后一条消息给出更新后的交付报告：针对反馈的修正、涉及文件、真实验证结果、遗留问题。',
  ].join('\n')
}
