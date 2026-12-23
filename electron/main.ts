import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app as electronApp,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  Tray,
} from 'electron'
import electronUpdater from 'electron-updater'
import { getDeploymentsSnapshot, getRunningDeploymentCount } from '../server/deployment.ts'
import { startServer, stopServer } from '../server/index.ts'

const { autoUpdater } = electronUpdater

const currentDir = dirname(fileURLToPath(import.meta.url))
const configuredServerPort = Number(process.env.PORT || 0)
let appUrl = ''
const preloadPath = join(currentDir, 'preload.cjs')
const floatingPagePath = join(currentDir, '..', 'electron', 'floating.html')

let mainWindow: BrowserWindow | undefined
let floatingWindow: BrowserWindow | undefined
let tray: Tray | undefined
let forceQuit = false
let pendingOpenPath = ''
let statusTimer: NodeJS.Timeout | undefined
let updateTimer: NodeJS.Timeout | undefined
let updateDownloading = false
type DesktopUpdatePhase = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'check-error' | 'download-error'
type DesktopUpdateState = {
  phase: DesktopUpdatePhase
  supported: boolean
  currentVersion: string
  availableVersion?: string
  releaseNotes?: string
  percent?: number
  message?: string
}
type SavedProject = {
  path: string
  name: string
  remote?: string
  developmentBranch: string
  lastPublishedAt: string
}
let updateState: DesktopUpdateState = {
  phase: 'idle',
  supported: electronApp.isPackaged && process.platform === 'win32',
  currentVersion: electronApp.getVersion(),
}
let checkForUpdates = async () => {}
const previousStatuses = new Map<string, string>()
const previewDeploymentCount = process.env.LAUNCHLINE_FLOATING_PREVIEW === '1' ? 1 : 0

const iconSvg = `
<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#303733"/>
  <path d="M20 42c9-2 20-11 23-25 4 1 7 4 8 8-2 12-10 21-23 25l-8-8Z" fill="#8ed0ad"/>
  <circle cx="39" cy="27" r="4" fill="#fbfcf9"/>
  <path d="M19 35l-6 7 9 1M29 47l-5 7-2-9" fill="none" stroke="#fbfcf9" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`

function desktopIcon() {
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(iconSvg).toString('base64')}`)
}

function hydrateMacShellEnvironment() {
  if (process.platform !== 'darwin') return
  const shell = process.env.SHELL || '/bin/zsh'
  try {
    const shellPath = execFileSync(shell, ['-ilc', 'printf %s "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim()
    if (shellPath) process.env.PATH = shellPath
    process.env.SHELL = shell
  } catch {
    process.env.PATH = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      process.env.PATH || '',
    ].filter(Boolean).join(':')
  }
}

function validDirectory(path: string) {
  try {
    return Boolean(path && existsSync(path) && statSync(path).isDirectory())
  } catch {
    return false
  }
}

function savedProjectsPath() {
  return join(electronApp.getPath('userData'), 'saved-projects.json')
}

async function readSavedProjects(): Promise<SavedProject[]> {
  try {
    const contents = await readFile(savedProjectsPath(), 'utf8')
    const value = JSON.parse(contents)
    if (!Array.isArray(value)) return []
    return value.filter((item): item is SavedProject => Boolean(
      item
      && typeof item.path === 'string'
      && typeof item.name === 'string'
      && typeof item.developmentBranch === 'string'
      && typeof item.lastPublishedAt === 'string',
    ))
  } catch {
    return []
  }
}

async function writeSavedProjects(projects: SavedProject[]) {
  await writeFile(savedProjectsPath(), `${JSON.stringify(projects, null, 2)}\n`, 'utf8')
}

function normalizedProjectPath(path: string) {
  const normalized = resolve(path).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function runningDeploymentCount() {
  return Math.max(previewDeploymentCount, getRunningDeploymentCount())
}

function extractDirectoryArgument(args: string[], workingDirectory = process.cwd()) {
  for (const argument of args) {
    if (!argument || argument === '.' || argument.startsWith('--')) continue
    const candidate = isAbsolute(argument) ? argument : resolve(workingDirectory, argument)
    if (candidate !== resolve(process.cwd()) && validDirectory(candidate)) return candidate
  }
  return ''
}

function sendOpenPath(path: string) {
  if (!validDirectory(path)) return
  pendingOpenPath = path
  showMainWindow()
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('desktop:open-path', path)
    pendingOpenPath = ''
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 920,
    minWidth: 390,
    minHeight: 680,
    show: false,
    backgroundColor: '#eef0ed',
    icon: desktopIcon(),
    title: 'Launchline',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  void mainWindow.loadURL(appUrl)
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingOpenPath) {
      mainWindow?.webContents.send('desktop:open-path', pendingOpenPath)
      pendingOpenPath = ''
    }
  })
  mainWindow.on('close', (event) => {
    if (forceQuit || runningDeploymentCount() === 0) return
    event.preventDefault()
    mainWindow?.hide()
    showFloatingWindow()
  })
  mainWindow.on('closed', () => {
    mainWindow = undefined
  })
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow()
  floatingWindow?.hide()
  mainWindow?.show()
  mainWindow?.focus()
}

function ensureTray() {
  if (tray) return
  tray = new Tray(desktopIcon().resize({ width: 18, height: 18 }))
  tray.setToolTip('Launchline')
  tray.on('click', showMainWindow)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Launchline', click: showMainWindow },
    { label: '显示部署悬浮球', click: showFloatingWindow },
    { label: '隐藏部署悬浮球', click: () => floatingWindow?.hide() },
    { type: 'separator' },
    { label: '退出应用', click: quitApplication },
  ]))
}

function createFloatingWindow() {
  const { workArea } = screen.getPrimaryDisplay()
  floatingWindow = new BrowserWindow({
    width: 82,
    height: 82,
    x: workArea.x + workArea.width - 102,
    y: workArea.y + workArea.height - 112,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  floatingWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  floatingWindow.setAlwaysOnTop(true, 'floating')
  floatingWindow.webContents.on('context-menu', () => {
    Menu.buildFromTemplate([
      { label: '打开部署任务', click: showMainWindow },
      { label: '隐藏悬浮球', click: () => floatingWindow?.hide() },
      { type: 'separator' },
      { label: '退出 Launchline', click: quitApplication },
    ]).popup({ window: floatingWindow })
  })
  floatingWindow.on('closed', () => {
    floatingWindow = undefined
  })
  void floatingWindow.loadFile(floatingPagePath)
}

function showFloatingWindow() {
  ensureTray()
  if (!floatingWindow || floatingWindow.isDestroyed()) createFloatingWindow()
  floatingWindow?.showInactive()
  floatingWindow?.webContents.send('desktop:deployment-count', runningDeploymentCount())
}

function quitApplication() {
  forceQuit = true
  electronApp.quit()
}

function showDeploymentNotification(title: string, body: string) {
  const notification = new Notification({
    title,
    body,
    icon: desktopIcon(),
    silent: false,
  })
  notification.on('click', showMainWindow)
  notification.show()
}

function watchDeployments() {
  statusTimer = setInterval(() => {
    const deployments = getDeploymentsSnapshot()
    for (const deployment of deployments) {
      const previous = previousStatuses.get(deployment.id)
      const status = deployment.taskChoice ? `waiting:${deployment.taskChoice.id}` : deployment.status
      const project = basename(deployment.path)
      if (deployment.taskChoice && previous !== status) {
        showDeploymentNotification('部署等待选择任务', `${project} · ${deployment.taskChoice.environment}，请在执行日志下方选择发布任务`)
      } else if ((previous === 'running' || previous?.startsWith('waiting:')) && deployment.status !== 'running') {
        const success = deployment.status === 'success'
        const cancelled = deployment.status === 'cancelled'
        showDeploymentNotification(
          success ? '部署成功' : cancelled ? '部署已取消' : '部署失败',
          success ? `${project} 已完成全部部署步骤` : `${project}：${deployment.error || (cancelled ? '任务已取消' : '请打开 Launchline 查看日志')}`,
        )
      }
      previousStatuses.set(deployment.id, status)
    }
    const runningCount = Math.max(previewDeploymentCount, deployments.filter((deployment) => deployment.status === 'running').length)
    floatingWindow?.webContents.send('desktop:deployment-count', runningCount)
    if (tray) tray.setToolTip(runningCount ? `Launchline · ${runningCount} 个任务部署中` : 'Launchline')
  }, 1000)
}

function publishUpdateState(nextState: Partial<DesktopUpdateState>) {
  updateState = { ...updateState, ...nextState, currentVersion: electronApp.getVersion() }
  mainWindow?.webContents.send('desktop:update-state', updateState)
}

async function downloadAvailableUpdate() {
  if (updateDownloading || !['available', 'download-error'].includes(updateState.phase)) return
  updateDownloading = true
  publishUpdateState({ phase: 'downloading', percent: 0, message: undefined })
  try {
    await autoUpdater.downloadUpdate()
  } catch (error) {
    updateDownloading = false
    mainWindow?.setProgressBar(-1)
    const message = error instanceof Error ? error.message : '请稍后重试，或从 GitHub Releases 手动下载安装包。'
    publishUpdateState({ phase: 'download-error', message })
  }
}

function installDownloadedUpdate() {
  if (updateState.phase !== 'downloaded') return
  forceQuit = true
  setImmediate(() => autoUpdater.quitAndInstall(false, true))
}

function configureAutoUpdater() {
  if (!updateState.supported) return

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false

  autoUpdater.on('update-not-available', (info) => {
    const releaseNotes = info.version === updateState.currentVersion && typeof info.releaseNotes === 'string'
      ? info.releaseNotes
      : undefined
    publishUpdateState({ phase: 'up-to-date', availableVersion: undefined, releaseNotes })
  })

  autoUpdater.on('update-available', (info) => {
    publishUpdateState({
      phase: 'available',
      availableVersion: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    const percent = Math.max(0, Math.min(100, progress.percent))
    publishUpdateState({ phase: 'downloading', percent })
    mainWindow?.setProgressBar(percent / 100)
  })

  autoUpdater.on('update-downloaded', (info) => {
    updateDownloading = false
    mainWindow?.setProgressBar(-1)
    publishUpdateState({ phase: 'downloaded', availableVersion: info.version, percent: 100, message: undefined })
  })

  autoUpdater.on('error', (error) => {
    console.error('[auto-update]', error)
  })

  checkForUpdates = async () => {
    if (updateDownloading || updateState.phase === 'checking' || updateState.phase === 'downloaded') return
    publishUpdateState({ phase: 'checking', availableVersion: undefined, percent: undefined, message: undefined })
    try {
      const result = await autoUpdater.checkForUpdates()
      if (!result) publishUpdateState({ phase: 'check-error', message: '暂时无法检查更新，请稍后重试。' })
    } catch (error) {
      const message = error instanceof Error ? error.message : '检查更新失败'
      publishUpdateState({ phase: 'check-error', message })
    }
  }
  void checkForUpdates()
  updateTimer = setInterval(() => void checkForUpdates(), 4 * 60 * 60 * 1000)
}

ipcMain.handle('desktop:select-directories', async (_event, initialPath: string) => {
  const options: Electron.OpenDialogOptions = {
    title: '选择一个或多个需要部署的 Git 项目',
    defaultPath: validDirectory(initialPath) ? initialPath : undefined,
    properties: ['openDirectory', 'multiSelections'],
  }
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options)
  return result.canceled ? [] : result.filePaths
})
ipcMain.handle('desktop:saved-projects:list', async () => {
  const projects = await readSavedProjects()
  const valid = projects.filter((project) => validDirectory(project.path))
  const removed = projects.filter((project) => !validDirectory(project.path))
  if (removed.length) await writeSavedProjects(valid)
  return { projects: valid, removed }
})
ipcMain.handle('desktop:saved-projects:save', async (_event, project: SavedProject) => {
  if (!validDirectory(project?.path)) throw new Error('项目目录不存在或无法访问')
  const projects = await readSavedProjects()
  const projectPath = normalizedProjectPath(project.path)
  const nextProject = {
    ...project,
    path: resolve(project.path),
    name: project.name || basename(project.path),
    developmentBranch: project.developmentBranch || 'dev',
  }
  const existingIndex = projects.findIndex((item) => normalizedProjectPath(item.path) === projectPath)
  if (existingIndex === -1) projects.unshift(nextProject)
  else projects.splice(existingIndex, 1, nextProject)
  await writeSavedProjects(projects)
  return nextProject
})
ipcMain.handle('desktop:saved-projects:reorder', async (_event, orderedPaths: string[]) => {
  const projects = await readSavedProjects()
  const order = new Map(
    (Array.isArray(orderedPaths) ? orderedPaths : [])
      .filter((path): path is string => typeof path === 'string' && Boolean(path.trim()))
      .map((path, index) => [normalizedProjectPath(path), index]),
  )
  projects.sort((left, right) => {
    const leftIndex = order.get(normalizedProjectPath(left.path)) ?? Number.MAX_SAFE_INTEGER
    const rightIndex = order.get(normalizedProjectPath(right.path)) ?? Number.MAX_SAFE_INTEGER
    return leftIndex - rightIndex
  })
  await writeSavedProjects(projects)
})
ipcMain.handle('desktop:get-update-state', () => updateState)
ipcMain.on('desktop:check-for-updates', () => void checkForUpdates())
ipcMain.on('desktop:download-update', () => void downloadAvailableUpdate())
ipcMain.on('desktop:install-update', installDownloadedUpdate)
ipcMain.on('desktop:restore-main', showMainWindow)
ipcMain.on('desktop:hide-floating', () => floatingWindow?.hide())
ipcMain.on('desktop:quit', quitApplication)

electronApp.on('open-file', (event, path) => {
  event.preventDefault()
  sendOpenPath(path)
})

const hasSingleInstanceLock = electronApp.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  electronApp.quit()
} else {
  electronApp.on('second-instance', (_event, argv, workingDirectory) => {
    const path = extractDirectoryArgument(argv, workingDirectory)
    if (path) sendOpenPath(path)
    else showMainWindow()
  })

  electronApp.whenReady().then(async () => {
    electronApp.setName('Launchline')
    hydrateMacShellEnvironment()
    const serverRuntime = await startServer(configuredServerPort)
    appUrl = `http://127.0.0.1:${serverRuntime.port}`
    pendingOpenPath ||= extractDirectoryArgument(process.argv)
    createMainWindow()
    watchDeployments()
    configureAutoUpdater()
  })
}

electronApp.on('activate', showMainWindow)
electronApp.on('window-all-closed', () => {
  if (runningDeploymentCount() > 0 && !forceQuit) {
    showFloatingWindow()
    return
  }
  quitApplication()
})
electronApp.on('before-quit', () => {
  forceQuit = true
  if (statusTimer) clearInterval(statusTimer)
  if (updateTimer) clearInterval(updateTimer)
})
electronApp.on('will-quit', () => {
  void stopServer()
})
