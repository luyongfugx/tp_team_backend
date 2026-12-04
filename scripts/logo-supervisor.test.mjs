import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServices } from './start-with-logo-worker.mjs'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
test('worker restarts independently and shutdown waits for the active job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logo-supervisor-')), file = join(dir, 'events')
  const worker = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(file)},'start\\n');
    if(fs.readFileSync(${JSON.stringify(file)},'utf8').split('start').length===2) process.exit(1);
    process.on('SIGTERM',()=>setTimeout(()=>{fs.appendFileSync(${JSON.stringify(file)},'finished\\n');process.exit(0)},80));setInterval(()=>{},1000)`
  const services = startServices({ restartDelay: 10, shutdownTimeout: 2000, commands: {
    web: [process.execPath, '-e', 'setInterval(()=>{},1000)'], worker: [process.execPath, '-e', worker],
  } })
  try {
    for(let n=0;n<100;n++) { if((await readFile(file,'utf8').catch(()=>'' )).split('start').length>=3) break; await wait(20) }
    assert.equal((await readFile(file,'utf8')).split('start').length,3)
    services.stop(); assert.equal(await services.done,0)
    assert.match(await readFile(file,'utf8'), /finished/)
  } finally { services.stop(); await services.done; await rm(dir,{recursive:true,force:true}) }
})
