import xterm from '@xterm/headless'
import { randomUUID } from 'node:crypto'

export type ReleaseTarget = {
  environment: string
  task: string
  taskOptional: boolean
}

export type TaskChoice = {
  id: string
  environment: string
  expected: string
  options: string[]
}

export class ReleaseSelectionFailure extends Error {}

const environmentPrompt = '请选择环境'
const taskPrompt = '请选择你需要发版的任务'
const confirmationPrompt = /^(?:\?\s+.*|\+(?:-+\+)+\s+)\([Yy]\/[Nn]\)$/
const targetConfirmation = /^确认发版\s*[?？]\s*\([Yy]\/[Nn]\)X?$/
const tableHeader = /^\|\s*环境\s*\|\s*POD\s*\|$/i
const tableRow = /^\|\s*([^|]+?)\s*\|\s*[^|]+\|$/
const tableBorder = /^\+-+\+-+\+$/

function readConfirmation(lines: string[]) {
  // The terminal is scanned bottom-up. Newer CRS versions put the question
  // below the target table, with the prompt marker on the heading instead.
  const index = lines.findIndex((line) => confirmationPrompt.test(line) || targetConfirmation.test(line))
  if (index < 0 || lines[index].startsWith('?')) return { index }

  if (targetConfirmation.test(lines[index])) {
    const heading = lines.findIndex((line, i) => i > index && /^\?\s+部署目标\s*[:：]?X?$/.test(line))
    if (heading < 0) return { index: -1 }
    const table = lines.slice(index + 1, heading).filter(Boolean).reverse()
    if (table.length < 5 || !tableBorder.test(table[0]) || !tableHeader.test(table[1])
      || !tableBorder.test(table[2]) || !tableBorder.test(table[table.length - 1])) return { index: -1 }
    const environments: string[] = []
    for (const row of table.slice(3, -1)) {
      if (tableBorder.test(row)) continue
      const environment = row.match(tableRow)?.[1]?.trim()
      if (!environment) return { index: -1 }
      environments.push(environment)
    }
    return { index, environments }
  }

  // Older multiline questions append the default answer to the bottom border.
  const questionIndex = lines.indexOf('?', index + 1)
  if (questionIndex < 0) return { index: -1 }
  const summary = lines.slice(index + 1, questionIndex)
  const headerIndex = summary.findIndex((line) => tableHeader.test(line))
  if (headerIndex < 0 || !summary.slice(headerIndex + 1).some((line) => /^部署信息\s*[:：]$/.test(line))) {
    return { index: -1 }
  }
  const environments = summary.slice(0, headerIndex)
    .flatMap((line) => line.match(tableRow)?.[1] ?? [])
  return { index, environments }
}

export const releaseTerminalSize = { cols: 120, rows: 30 }

export function createReleaseInteraction(target: ReleaseTarget, log: (message: string) => void) {
  const terminal = new xterm.Terminal({ ...releaseTerminalSize, allowProposedApi: true, scrollback: 100 })
  let stage: 'environment' | 'task' | 'confirm' | 'submitted' = 'environment'
  let awaitingAnswer = false
  let sawTaskMenu = false
  let pending: TaskChoice | undefined
  let moveUp = false
  let lastFocus: string | undefined
  const visited = new Set<string>()

  return {
    capture(chunk: string, onParsed: () => void) {
      terminal.write(chunk, onParsed)
    },
    dispose() {
      terminal.dispose()
    },
    selectTask(choiceId: string, task: string) {
      if (!pending || pending.id !== choiceId || !pending.options.includes(task)) return false
      // This target is shared by retries of the same step, never across environments.
      target.task = task
      pending = undefined
      visited.clear()
      lastFocus = undefined
      return true
    },
    nextInput(stalled = false): string | TaskChoice | undefined {
      if (pending) return
      // ConPTY can repaint a portion of a line and prepend an OSC window title.
      const screen = terminal.buffer.active
      const lines: string[] = []
      for (let row = screen.baseY + terminal.rows - 1; row >= 0; row -= 1) {
        lines.push(screen.getLine(row)?.translateToString(true).trim() ?? '')
      }
      const { index: confirmIndex, environments } = readConfirmation(lines)
      const findPrompt = (prompt: string) => lines.findIndex((line) =>
        /^[?✓✔√]\s+/.test(line) && line.slice(1).trimStart().startsWith(prompt),
      )
      const taskPromptIndex = findPrompt(taskPrompt)

      while (stage === 'environment' || stage === 'task') {
        const isEnvironment = stage === 'environment'
        const prompt = isEnvironment ? environmentPrompt : taskPrompt
        const expected = isEnvironment ? target.environment : target.task
        const promptIndex = isEnvironment ? findPrompt(prompt) : taskPromptIndex

        if (awaitingAnswer) {
          // Wait for the next prompt so a split PTY write can't truncate the answer.
          const nextPromptIndex = isEnvironment && taskPromptIndex >= 0 ? taskPromptIndex : confirmIndex
          if (nextPromptIndex < 0) return
          const label = promptIndex > nextPromptIndex
            ? lines[promptIndex].slice(1).trimStart().slice(prompt.length).trim()
            : ''
          if (label !== expected) {
            throw new ReleaseSelectionFailure(`${prompt}回显为「${label || '无'}」，预期「${expected}」`)
          }
          log(`已核验${isEnvironment ? '发布环境' : '发布任务'}「${expected}」`)
          awaitingAnswer = false
          lastFocus = undefined
          visited.clear()
          stage = isEnvironment ? 'task' : 'confirm'
          continue
        }

        if (confirmIndex >= 0 && (promptIndex < 0 || confirmIndex < promptIndex)) {
          if (!isEnvironment && target.taskOptional && promptIndex < 0 && !sawTaskMenu) {
            stage = 'confirm'
            break
          }
          throw new ReleaseSelectionFailure(`发布确认前未核验「${expected}」`)
        }
        if (promptIndex < 0) return
        const focused = lines.slice(0, promptIndex)
          .find((line) => /^[❯›>]\s+/.test(line))?.slice(1).trim()
        if (!focused || (lastFocus === focused && !stalled)) return
        if (!isEnvironment) sawTaskMenu = true
        if (focused === expected) {
          awaitingAnswer = true
          return '\r'
        }
        if (visited.has(focused)) {
          if (isEnvironment) throw new ReleaseSelectionFailure(`${prompt}的列表中找不到「${expected}」`)
          // Only offer labels actually focused by CRS, including across paginated menus.
          if (lastFocus === focused) moveUp = !moveUp
          pending = { id: randomUUID(), environment: target.environment, expected, options: [...visited] }
          return pending
        }
        visited.add(focused)
        lastFocus = focused
        return (terminal.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + (moveUp ? 'A' : 'B')
      }

      if (stage === 'confirm' && confirmIndex >= 0) {
        if (environments && (!environments.length || environments.some((environment) => environment !== target.environment))) {
          throw new ReleaseSelectionFailure(
            `部署摘要中的环境为「${environments.join('、') || '无'}」，预期「${target.environment}」`,
          )
        }
        stage = 'submitted'
        return 'Y\r'
      }
    },
    get submitted() {
      return stage === 'submitted'
    },
    get navigatingTasks() {
      return stage === 'task' && !pending && !awaitingAnswer && visited.size > 0
    },
  }
}
