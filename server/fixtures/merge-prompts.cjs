// Local prompt simulation only: never calls crs2, Git, or deployment services.
const readline = require('node:readline')

const variant = process.argv[2] || 'current'
const description = process.argv[3] || ''
const title = variant === 'legacy' ? 'fix: 手动标题' : ''
const explicitReviewer = variant.startsWith('explicit-')
if (explicitReviewer) {
  const reviewer = process.argv.slice(4).find((arg) => arg.startsWith('--reviewer='))?.slice('--reviewer='.length)
  // The CLI's logged-in user defaults to the first row; Git maps to another row.
  const candidates = ['黄俊良', '姚博', '侯俊宇']
  const expected = variant === 'explicit-current' ? '侯俊宇' : '姚博'
  if (!candidates.includes(reviewer) || reviewer !== expected) {
    process.stderr.write(`Wrong explicit reviewer: ${JSON.stringify(reviewer)}\n`)
    process.exit(1)
  }
  process.stdout.write(`CLI_DEFAULT:黄俊良\nREVIEWER_MATCHED:${reviewer}\n`)
}
const questions = [
  ...(explicitReviewer ? [] : [variant === 'legacy'
    ? ['请选择项目评审人', '\u001b[B\u001b[B']
    : variant === 'legacy-owner'
      ? ['请选择项目评审Owner', '\u001b[B\u001b[B']
      : ['请选择本次合并的主评审人（Owner 列表在前，也可自定义）\n  [Owner] 黄俊良\n  [Owner] 姚博\n❯ [Owner] 侯俊宇\n  赵尚明', '']]),
  ['请输入本次Merge的总结标题（Angular 风格）', title],
  ...(variant === 'manual-description'
    ? [['AI PR 未开启或控制面未提供可选引擎，请输入本次 MR 的人工描述（可留空）', description]]
    : [
        ...(variant.startsWith('legacy') ? [['请输入本次Merge的具体描述信息', description]] : []),
        ['是否为本次 MR 开启 AI PR 评审？', 'no'],
        ['是否记住「不开启 AI PR」此选择（之后 em 不再询问）？', 'no'],
        ['本次未开启 AI PR，是否仍补充需求、设计稿等评审详细信息到 MR 描述？', 'no'],
      ]),
]

let index = 0
if (process.stdin.isTTY) process.stdin.setRawMode(true)
const input = readline.createInterface({ input: process.stdin, terminal: false })
process.stdout.write(`${questions[index][0]}\n`)
input.on('line', (answer) => {
  if (answer !== questions[index][1]) {
    process.stderr.write(`Unexpected input for question ${index}: ${JSON.stringify(answer)}\n`)
    process.exit(1)
  }
  if (index === 0 && !explicitReviewer) process.stdout.write('REVIEWER_CONFIRMED\n')
  if (questions[index][0].includes('请输入本次Merge的总结标题')) process.stdout.write('TITLE_CONFIRMED\n')
  index += 1
  if (index === questions.length) {
    process.stdout.write('MERGE_PROMPTS_COMPLETE\n')
    process.exit(0)
  }
  // A new prompt must arrive before the next answer is sent.
  setTimeout(() => process.stdout.write(`${questions[index][0]}\n`), 50)
})
