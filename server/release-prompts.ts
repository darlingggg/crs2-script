import { stripVTControlCharacters } from 'node:util'

export type ReleaseTarget = {
  environment: string
  task: string
  taskOptional: boolean
}

export class ReleaseSelectionFailure extends Error {}

const environmentPrompt = '请选择环境'
const taskPrompt = '请选择你需要发版的任务'

export function createReleaseInteraction(target: ReleaseTarget, log: (message: string) => void) {
  let stage: 'environment' | 'task' | 'confirm' | 'submitted' = 'environment'
  let awaitingAnswer = false
  let buffer = ''
  const visited = new Set<string>()

  return {
    capture(chunk: string) {
      buffer += chunk
    },
    nextInput(): string | undefined {
      // Inquirer and ConPTY both rewrite prompt lines. Node's ANSI stripper
      // leaves the X from ConPTY's erase-character sequence behind.
      const lines = stripVTControlCharacters(buffer
        .replace(/\x1b\[\d*X/g, '')
        .replace(/\x1b\[(?:[\d;]*[FGHf]|2K)/g, '\n'))
        .split(/[\r\n]+/).map((line) => line.trim()).reverse()
      const confirmIndex = lines.findIndex((line) => /^\?\s+.*\((?:Y\/n|y\/N|y\/n)\)$/.test(line))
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
          visited.clear()
          stage = isEnvironment ? 'task' : 'confirm'
          continue
        }

        if (confirmIndex >= 0 && (promptIndex < 0 || confirmIndex < promptIndex)) {
          if (!isEnvironment && target.taskOptional && promptIndex < 0 && visited.size === 0) {
            stage = 'confirm'
            break
          }
          throw new ReleaseSelectionFailure(`发布确认前未核验「${expected}」`)
        }
        if (promptIndex < 0) return
        const focused = lines.slice(0, promptIndex)
          .find((line) => /^[❯›>]\s+/.test(line))?.slice(1).trim()
        if (!focused) return
        buffer = ''
        if (focused === expected) {
          awaitingAnswer = true
          return '\r'
        }
        if (visited.has(focused)) {
          throw new ReleaseSelectionFailure(`${prompt}的列表中找不到「${expected}」`)
        }
        visited.add(focused)
        return '\x1b[B'
      }

      if (stage === 'confirm' && confirmIndex >= 0) {
        stage = 'submitted'
        return 'y\r'
      }
    },
    get submitted() {
      return stage === 'submitted'
    },
  }
}
