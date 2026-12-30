import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import express from 'express'
import { parseProjectOwners, pollProductionRelease, registerDeploymentRoutes, resolveMergeReviewer, resolveProjectOwners, retryRelease, runCommand, validateWorkflowConfig } from './deployment.ts'
import { createReleaseInteraction } from './release-prompts.ts'

test('resolves git usernames embedded by newer crs owner output', () => {
  const output = [
    '| 项目名 | Owner |',
    '| mt-web | junliang.huang(黄俊良), junyu.hou(侯俊宇), bo.yao(姚博) |',
  ].join('\n')

  const parsed = parseProjectOwners(output)
  assert.deepEqual(resolveProjectOwners(parsed.owners, {}), [
    { displayName: '黄俊良', gitUserName: 'junliang.huang', mapped: true },
    { displayName: '侯俊宇', gitUserName: 'junyu.hou', mapped: true },
    { displayName: '姚博', gitUserName: 'bo.yao', mapped: true },
  ])
})

test('keeps supporting the legacy display-name mapping', () => {
  const owners = resolveProjectOwners(['黄俊良', '侯俊宇'], {
    黄俊良: 'junliang.huang',
    侯俊宇: 'junyu.hou',
  })

  assert.equal(owners[1].gitUserName, 'junyu.hou')
})

test('resolves merge reviewer from the existing Git user mapping', async () => {
  const ownerMap = JSON.parse(await readFile(new URL('../project-owner-map.json', import.meta.url), 'utf8'))
  const owners = resolveProjectOwners(['黄俊良', '姚博', '侯俊宇'], ownerMap)
  for (const [displayName, gitUserName] of Object.entries(ownerMap)) {
    const access = {
      projectName: 'local-test',
      currentGitUser: ` ${String(gitUserName).toUpperCase()} `,
      owners,
      isCurrentUserOwner: true,
      reviewerRequired: false,
    }
    assert.equal(resolveMergeReviewer(access, ''), displayName)
  }
  assert.equal(resolveMergeReviewer({
    projectName: 'local-test', currentGitUser: 'other.user', owners,
    isCurrentUserOwner: false, reviewerRequired: true,
  }, '姚博'), '姚博')
  assert.equal(resolveMergeReviewer(null, ''), '')
})

test('validates the editable workflow config', async () => {
  const config = JSON.parse(await readFile(new URL('../deploy.workflow.json', import.meta.url), 'utf8'))
  assert.equal(validateWorkflowConfig(config).targetBranch, 'master')
  for (const name of ['merge', 'testRelease', 'productionRelease']) {
    assert.equal(config.commands[name].program, 'crs')
  }

  const invalid = structuredClone(config)
  delete invalid.commands.merge
  assert.throws(() => validateWorkflowConfig(invalid), /commands\.merge 配置不完整/)

  const missingRetry = structuredClone(config)
  delete missingRetry.releaseErrorRetry
  assert.throws(() => validateWorkflowConfig(missingRetry), /releaseErrorRetry 配置不完整/)
})

for (const variant of ['current', 'manual-description', 'legacy', 'legacy-owner']) {
  test(`merge confirms reviewer and title separately (${variant})`, async () => {
    const config = validateWorkflowConfig(JSON.parse(await readFile(new URL('../deploy.workflow.json', import.meta.url), 'utf8')))
    const session = {
      path: process.cwd(),
      cancelled: false,
      steps: [{ id: 'merge', label: '模拟合并交互', status: 'running' }],
      logs: [],
    } as unknown as Parameters<typeof runCommand>[0]
    const description = '本地模拟描述'
    const title = variant === 'legacy' ? 'fix: 手动标题' : ''
    const result = await runCommand(session, 'merge', {
      ...config.commands.merge,
      interactive: false,
      program: 'node',
      args: [fileURLToPath(new URL('./fixtures/merge-prompts.cjs', import.meta.url)), variant, description],
      timeoutMs: 15000,
    }, {
      // New crs already focuses the current user (third row): do not move it again.
      reviewerKeys: '\u001b[B\u001b[B',
      mergeTitleResponse: title,
      mergeDescription: description,
    })
    assert.equal(result.exitCode, 0, result.output)
    assert.match(result.output, /REVIEWER_CONFIRMED/)
    assert.match(result.output, /TITLE_CONFIRMED/)
    assert.match(result.output, /MERGE_PROMPTS_COMPLETE/)
  })
}

for (const isCurrentUserOwner of [true, false]) {
  test(`merge explicitly matches the mapped reviewer even when CLI defaults to someone else (owner=${isCurrentUserOwner})`, async () => {
    const config = validateWorkflowConfig(JSON.parse(await readFile(new URL('../deploy.workflow.json', import.meta.url), 'utf8')))
    const ownerMap = JSON.parse(await readFile(new URL('../project-owner-map.json', import.meta.url), 'utf8'))
    const reviewer = resolveMergeReviewer({
      projectName: 'local-test',
      currentGitUser: isCurrentUserOwner ? 'junyu.hou' : 'other.user',
      owners: resolveProjectOwners(['黄俊良', '姚博', '侯俊宇'], ownerMap),
      isCurrentUserOwner,
      reviewerRequired: !isCurrentUserOwner,
    }, '姚博')
    const session = {
      path: process.cwd(), cancelled: false,
      steps: [{ id: 'merge', label: '模拟指定评审人', status: 'running' }], logs: [],
    } as unknown as Parameters<typeof runCommand>[0]
    const result = await runCommand(session, 'merge', {
      ...config.commands.merge,
      interactive: false,
      program: 'node',
      args: [fileURLToPath(new URL('./fixtures/merge-prompts.cjs', import.meta.url)),
        isCurrentUserOwner ? 'explicit-current' : 'explicit-selected', '', ...config.commands.merge.args],
      timeoutMs: 15000,
    }, { mergeReviewer: reviewer, mergeTitleResponse: '', mergeDescription: '', reviewerKeys: '' })
    assert.equal(result.exitCode, 0, result.output)
    assert.match(result.output, new RegExp(`REVIEWER_MATCHED:${isCurrentUserOwner ? '侯俊宇' : '姚博'}`))
    assert.match(result.output, /TITLE_CONFIRMED/)
    assert.match(result.output, /MERGE_PROMPTS_COMPLETE/)
  })
}

test('release succeeds immediately without waiting or retrying', async () => {
  const attempts: number[] = []
  const waits: number[] = []
  await retryRelease(
    { intervalMs: 15000, maxAttempts: 2 },
    async (attempt) => { attempts.push(attempt) },
    async (ms) => { waits.push(ms) },
    () => assert.fail('unexpected retry'),
  )
  assert.deepEqual(attempts, [1])
  assert.deepEqual(waits, [])
})

test('recognizes the environment after the ConPTY window title and a partial redraw', async (t) => {
  const interaction = createReleaseInteraction({ environment: '国内(测试)', task: 'tbox-prod', taskOptional: false }, () => {})
  t.after(() => interaction.dispose())
  const write = (chunk: string) => new Promise<void>((resolve) => interaction.capture(chunk, resolve))

  // Initial output captured from the Windows crs environment prompt.
  await write('\x1b[2J\x1b[m\x1b[H\x1b]0;C:\\Windows\\system32\\cmd.exe ')
  await write('\x07\x1b[?25h? 请选择环境 ↑↓ 移动  \r\n❯ 国内(预发)\x1b[10X\r\n  国内(测试)\x1b[10X\r\n  国内(PROD)\x1b[10X\x1b[?25l')
  assert.equal(interaction.nextInput(), '\x1b[B')
  // ConPTY can redraw just the focus marks without printing the menu again.
  await write('\x1b[2;1H \x1b[3;1H❯')
  assert.equal(interaction.nextInput(), '\r')
})

for (const variant of ['reordered', 'production', 'missing', 'wrong-echo', 'wrong-environment', 'missing-task', 'summary', 'wrong-summary']) {
  test(`checks release selections using terminal redraws (${variant})`, async (t) => {
    const production = variant === 'production'
    const environment = production ? '国内(PROD)' : '国内(测试)'
    const target = {
      environment,
      task: 'tbox-prod',
      taskOptional: production,
    }
    const interaction = createReleaseInteraction(target, () => {})
    t.after(() => interaction.dispose())
    const confirmation = '? 确认发布 (Y/n)'
    const summary = (environment: string) => [
      '?',
      '项目: tbox-taoma',
      '分支: release-5',
      '最后提交: test: mock release',
      '部署信息:',
      '+---------------+----------+',
      '|      环境     |   POD    |',
      '+---------------+----------+',
      `|   ${environment}   | prodtest |`,
      '+---------------+----------+ (Y/n)',
    ].join('\x1b[12X\r\n')
    const taskPrompt = '请选择你需要发版的任务'
    const write = (chunk: string) => new Promise<void>((resolve) => interaction.capture(chunk, resolve))
    const capture = async (frame: string) => {
      await write('\x1b[2J\x1b[H' + frame + '\x1b[21X\x1b[21C')
      return interaction.nextInput()
    }

    assert.equal(await capture('? 请选择环境 ↑↓ 移动\r\n❯ 海外(PROD)\r\n  ' + environment), '\x1b[B')
    assert.equal(await capture('? 请选择环境 ↑↓ 移动\r\n  海外(PROD)\r\n❯ ' + environment), '\r')
    const environmentEcho = '? 请选择环境 ' + environment + '\x1b[9X\r\n'
    if (production) {
      assert.equal(await capture(environmentEcho + summary(environment)), 'Y\r')
    } else if (variant === 'wrong-environment') {
      await assert.rejects(capture('? 请选择环境 海外(PROD)\r\n' + confirmation), /回显为「海外\(PROD\)」/)
    } else if (variant === 'missing-task') {
      await assert.rejects(capture(environmentEcho + confirmation), /未核验「tbox-prod」/)
    } else {
      const menu = '? ' + taskPrompt + ' ↑↓ 移动\r\n'
      const task = variant === 'missing' ? 'tbox-prod-legacy' : 'tbox-prod'
      assert.equal(await capture(environmentEcho + menu + '  tbox-pre\r\n  ' + task + '\r\n❯ tbox-test'), '\x1b[B')
      assert.equal(await capture(menu + '❯ tbox-pre\r\n  ' + task + '\r\n  tbox-test'), '\x1b[B')
      assert.equal(await capture(menu + '  tbox-pre\r\n❯ ' + task + '\r\n  tbox-test'), variant === 'missing' ? '\x1b[B' : '\r')
      if (variant === 'missing') {
        const choice = await capture(menu + '  tbox-pre\r\n  ' + task + '\r\n❯ tbox-test')
        assert.ok(choice && typeof choice === 'object' && choice.id)
        assert.deepEqual(choice.options, ['tbox-test', 'tbox-pre', task])
        assert.equal(choice.environment, environment)
        assert.equal(choice.expected, target.task)
        assert.equal(interaction.selectTask('expired', task), false)
        assert.equal(interaction.selectTask(choice.id, 'unknown'), false)
        assert.equal(interaction.nextInput(), undefined)
        assert.equal(interaction.submitted, false)
        assert.equal(interaction.selectTask(choice.id, task), true)
        assert.equal(interaction.selectTask(choice.id, 'tbox-test'), false)
        assert.equal(target.task, task)
        assert.equal(interaction.nextInput(), '\x1b[B')
        assert.equal(await capture(menu + '❯ tbox-pre\r\n  ' + task + '\r\n  tbox-test'), '\x1b[B')
        assert.equal(await capture(menu + '  tbox-pre\r\n❯ ' + task + '\r\n  tbox-test'), '\r')
        assert.equal(await capture('? ' + taskPrompt + ' ' + task + '\r\n' + confirmation), 'Y\r')
      } else if (variant === 'wrong-echo') {
        await write('\x1b[2J\x1b[H? ' + taskPrompt + ' tbox-prod')
        assert.equal(interaction.nextInput(), undefined)
        await write('-legacy\r\n' + confirmation)
        assert.throws(() => interaction.nextInput(), /回显为「tbox-prod-legacy」/)
      } else if (variant === 'wrong-summary') {
        await assert.rejects(capture('? ' + taskPrompt + ' tbox-prod\r\n' + summary('国内(PROD)')), /部署摘要中的环境为「国内\(PROD\)」/)
      } else if (variant === 'summary') {
        await write('\x1b[2J\x1b[H? ' + taskPrompt + ' tbox-prod\r\n' + summary(environment).slice(0, -1))
        assert.equal(interaction.nextInput(), undefined)
        await write(')')
        assert.equal(interaction.nextInput(), 'Y\r')
      } else {
        assert.equal(await capture('? ' + taskPrompt + ' tbox-prod\r\n' + confirmation), 'Y\r')
      }
    }
    assert.equal(interaction.submitted, production || ['reordered', 'missing', 'summary'].includes(variant))
  })
}

for (const variant of ['test', 'production', 'mixed-targets', 'wrong-task', 'incomplete', 'other-question']) {
  test('handles CRS confirmation below the deployment target table (' + variant + ')', async (t) => {
    const production = variant === 'production'
    const environment = production ? '国内(PROD)' : '国内(测试)'
    const interaction = createReleaseInteraction({ environment, task: 'mtat-prod', taskOptional: production }, () => {})
    t.after(() => interaction.dispose())
    const write = (chunk: string) => new Promise<void>((resolve) => interaction.capture(chunk, resolve))
    await write('? 请选择环境\r\n❯ ' + environment)
    assert.equal(interaction.nextInput(), '\r')
    await write('\x1b[2J\x1b[H? 请选择环境 ' + environment + '\r\n')
    if (!production) {
      await write('? 请选择你需要发版的任务\r\n❯ mtat-prod')
      assert.equal(interaction.nextInput(), '\r')
      await write('\x1b[2J\x1b[H? 请选择你需要发版的任务 ' + (variant === 'wrong-task' ? 'other' : 'mtat-prod') + '\r\n')
    }
    const border = '+----------------+------------+'
    await write([
      '发版信息',
      '  项目名称  tpl-redeem-code',
      '  目标分支  release-18',
      '  最后提交  ai(theme): 更新主题',
      '? 部署目标' + (production ? 'X' : ''),
      border,
      '|      环境      |    POD     |',
      border,
      '|   ' + environment + '   |  prodtest  |',
      ...(variant === 'mixed-targets' ? ['| 国内(PROD) | prod |'] : []),
      ...(variant === 'incomplete' ? [] : [border]),
      variant === 'other-question' ? '是否继续其他操作? (Y/n' : production ? '确认发版?  (Y/n' : '确认发版？ (Y/n',
    ].join('\x1b[10X\r\n'))
    assert.equal(interaction.nextInput(), undefined)
    await write(production ? ')X' : ')\x1b[10X')
    if (variant === 'mixed-targets') {
      assert.throws(() => interaction.nextInput(), /部署摘要中的环境/)
    } else if (variant === 'wrong-task') {
      assert.throws(() => interaction.nextInput(), /回显为「other」/)
    } else if (variant === 'incomplete' || variant === 'other-question') {
      assert.equal(interaction.nextInput(), undefined)
    } else {
      assert.equal(interaction.nextInput(), 'Y\r')
      assert.equal(interaction.nextInput(), undefined)
    }
    assert.equal(interaction.submitted, variant === 'test' || production)
  })
}

test('a stalled production menu offers its only task and still requires an exact echo', async (t) => {
  const target = { environment: '国内(PROD)', task: 'missing', taskOptional: true }
  const interaction = createReleaseInteraction(target, () => {})
  t.after(() => interaction.dispose())
  const write = (frame: string) => new Promise<void>((resolve) => interaction.capture('\x1b[2J\x1b[H' + frame, resolve))
  await write('? 请选择环境\r\n❯ 国内(PROD)')
  assert.equal(interaction.nextInput(), '\r')
  await write('? 请选择环境 国内(PROD)\r\n? 请选择你需要发版的任务\r\n❯ only-task')
  assert.equal(interaction.nextInput(), '\x1b[B')
  assert.equal(interaction.nextInput(), undefined)
  const choice = interaction.nextInput(true)
  assert.ok(choice && typeof choice === 'object')
  assert.deepEqual(choice.options, ['only-task'])
  assert.equal(interaction.selectTask(choice.id, 'only-task'), true)
  assert.equal(interaction.nextInput(), '\r')
  await write('? 请选择你需要发版的任务 wrong-task\r\n? 确认发布 (Y/n)')
  assert.throws(() => interaction.nextInput(), /回显为「wrong-task」/)
  assert.equal(interaction.submitted, false)
})

test('release retries once after 15 seconds and stops after a second failure', async () => {
  const attempts: number[] = []
  const waits: number[] = []
  const retries: number[] = []
  await assert.rejects(
    retryRelease(
      { intervalMs: 15000, maxAttempts: 2 },
      async (attempt) => { attempts.push(attempt); throw new Error(`failure ${attempt}`) },
      async (ms) => { waits.push(ms) },
      (nextAttempt) => { retries.push(nextAttempt) },
    ),
    /failure 2/,
  )
  assert.deepEqual(attempts, [1, 2])
  assert.deepEqual(waits, [15000])
  assert.deepEqual(retries, [2])
})

test('release can succeed on its single retry', async () => {
  const attempts: number[] = []
  await retryRelease(
    { intervalMs: 15000, maxAttempts: 2 },
    async (attempt) => {
      attempts.push(attempt)
      if (attempt === 1) throw new Error('temporary error')
    },
    async () => undefined,
    () => undefined,
  )
  assert.deepEqual(attempts, [1, 2])
})

test('stops a release command as soon as it reports ERR', async () => {
  const session = {
    path: process.cwd(),
    cancelled: false,
    steps: [{ id: 'test_release', label: '发布国内测试', status: 'running' }],
    logs: [],
  } as unknown as Parameters<typeof runCommand>[0]
  const command = {
    label: '发布国内测试',
    program: 'node',
    args: [fileURLToPath(new URL('./fixtures/release-error.cjs', import.meta.url))],
    timeoutMs: 5000,
  }
  const startedAt = Date.now()
  await assert.rejects(runCommand(session, 'test_release', command, {}, true), /ERR request/)
  assert.ok(Date.now() - startedAt < command.timeoutMs, 'should stop before the command timeout')
})

test('production polling continues after ERR and succeeds on a later attempt', async () => {
  const attempts: number[] = []
  const waits: number[] = []
  const errors: number[] = []
  await pollProductionRelease(
    { intervalMs: 60000, maxAttempts: 10 },
    async (attempt) => {
      attempts.push(attempt)
      if (attempt === 1) throw new Error('ERR request failed')
      return { exitCode: attempt === 2 ? 1 : 0 }
    },
    async (ms) => { waits.push(ms) },
    () => undefined,
    (attempt) => { errors.push(attempt) },
  )
  assert.deepEqual(attempts, [1, 2, 3])
  assert.deepEqual(waits, [60000, 60000, 60000])
  assert.deepEqual(errors, [1])
})

test('production polling only fails after all attempts report ERR', async () => {
  const attempts: number[] = []
  const errors: number[] = []
  await assert.rejects(
    pollProductionRelease(
      { intervalMs: 60000, maxAttempts: 3 },
      async (attempt) => { attempts.push(attempt); throw new Error('ERR request failed') },
      async () => undefined,
      () => undefined,
      (attempt) => { errors.push(attempt) },
    ),
    /连续 3 次未成功/,
  )
  assert.deepEqual(attempts, [1, 2, 3])
  assert.deepEqual(errors, [1, 2, 3])
})

test('saves validated workflow config through the API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'launchline-config-'))
  const configPath = join(directory, 'deploy.workflow.json')
  const ownerMapPath = join(directory, 'project-owner-map.json')
  const original = JSON.parse(await readFile(new URL('../deploy.workflow.json', import.meta.url), 'utf8'))
  for (const name of ['merge', 'testRelease', 'productionRelease']) {
    original.commands[name].program = 'crs2'
  }
  await writeFile(configPath, JSON.stringify(original), 'utf8')
  await writeFile(ownerMapPath, '{}', 'utf8')

  const app = express()
  app.use(express.json())
  registerDeploymentRoutes(app, configPath, ownerMapPath, {
    inspectRepository: async (path) => ({
      isGitRepository: true,
      root: directory,
      branch: 'master',
      remote: `git@git.example.com:team/${path}.git`,
    }),
    syncPackageOwner: async () => ({ changed: false, message: '' }),
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))

  try {
    const port = (server.address() as AddressInfo).port
    const loaded = await fetch(`http://127.0.0.1:${port}/api/deployment/config`)
    assert.equal(loaded.status, 200)
    const { config } = await loaded.json()
    for (const name of ['merge', 'testRelease', 'productionRelease']) {
      assert.deepEqual(config.commands[name], { ...original.commands[name], program: 'crs' })
    }
    for (const [project, task] of [
      ['tbox-taoma', 'tbox-prod'],
      ['tbox-admin', 'tbox-prod'],
      ['tbox-tierlist', 'tbox-prod'],
      ['other', 'mtat-prod'],
    ]) {
      const prefill = await fetch(`http://127.0.0.1:${port}/api/deployment/prefill?path=${project}`)
      assert.equal(prefill.status, 200)
      assert.equal((await prefill.json()).config.testTask, task, project)
    }

    const updated = structuredClone(original)
    updated.display.testTask = 'config-api-test'
    const response = await fetch(`http://127.0.0.1:${port}/api/deployment/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: updated }),
    })
    assert.equal(response.status, 200)
    const saved = JSON.parse(await readFile(configPath, 'utf8'))
    assert.equal(saved.display.testTask, 'config-api-test')
    assert.deepEqual(saved.commands, config.commands)

    const invalidResponse = await fetch(`http://127.0.0.1:${port}/api/deployment/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { version: 2 } }),
    })
    assert.equal(invalidResponse.status, 400)
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).display.testTask, 'config-api-test')
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})
