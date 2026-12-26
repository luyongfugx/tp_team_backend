import { parentPort, workerData } from 'node:worker_threads'
import { openStore } from './store.mjs'

const db = openStore(workerData.file, workerData)
let next
function cleanup() {
  let delay = 30000
  try {
    if (db.prune(Date.now(), 1000) === 1000) delay = 250
  } catch {
    console.error('quality_cleanup_failed')
  }
  next = setTimeout(cleanup, delay)
}
if (!workerData.readOnly) cleanup()
parentPort.on('message', ({ id, value, stop }) => {
  if (stop) {
    clearTimeout(next)
    db.close()
    parentPort.close()
    return
  }
  try {
    const result = !workerData.readOnly ? db.ingest(value)
      : value.manager ? db.managerReport(value.manager,value.now) : db.report(value)
    parentPort.postMessage({id, result})
  } catch (error) {
    const code=value.manager && ['cursor_expired','invalid_query'].includes(error.code) ? error.code : undefined
    parentPort.postMessage({id, failed:true,code})
  }
})
parentPort.postMessage({ready:true})
