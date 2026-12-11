import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// Separate processes: an HTTP disconnect never owns or cancels a Logo job.
// Dokploy supervises this parent; the parent restarts a failed worker.
export function startServices({ commands, restartDelay = 2000, shutdownTimeout = 285000 } = {}) {
  commands ??= {
    web: [process.execPath, '--import', './scripts/error-file-logger.mjs', 'node_modules/next/dist/bin/next', 'start'],
    worker: [process.execPath, '--env-file-if-exists=.env', '--import', './scripts/error-file-logger.mjs', '--import', 'tsx', 'scripts/ai-logo-worker.ts'],
  }
  const children = new Map()
  let stopping = false, restart, deadline, exitCode = 0
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  function finish() {
    if (!stopping || children.size) return
    clearTimeout(deadline)
    process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal)
    resolveDone(exitCode)
  }
  function stop(code = 0) {
    if (stopping) return
    stopping = true; exitCode = code; clearTimeout(restart)
    for (const child of children.values()) child.kill('SIGTERM')
    deadline = setTimeout(() => { for (const child of children.values()) child.kill('SIGKILL') }, shutdownTimeout)
    finish()
  }
  function launch(name) {
    const [command, ...args] = commands[name]
    const child = spawn(command, args, { stdio: 'inherit' })
    children.set(name, child)
    child.once('error', () => stop(1))
    child.once('close', () => {
      children.delete(name)
      if (stopping) { finish(); return }
      if (name === 'web') { stop(1); return }
      console.warn('[ai-logo-supervisor] worker exited; restarting process, not provider requests')
      restart = setTimeout(() => launch('worker'), restartDelay)
    })
  }
  const onSignal = () => stop()
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal)
  launch('web'); launch('worker')
  return { stop, done }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await startServices().done
}
