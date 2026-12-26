import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chmodSync,linkSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {config,volumeReadToken,issue,checkWrite,checkRead} from '../access.mjs'
import {openStore} from '../store.mjs'
import {createManagerAuth} from '../manager-auth.mjs'

function volume(t) {
  const dir=mkdtempSync(join(tmpdir(),'quality-secrets-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'quality.sqlite')
  return {dir,file,path:join(dir,'.client-quality-secrets-v1'),
    env:{QUALITY_ENV:'dev',QUALITY_DB_PATH:file,QUALITY_VOLUME_SECRETS:'1'}}
}

test('volume keys are private and reused after SQLite restart, with no environment or upstream disclosure',async t=>{
  const {dir,file,path,env}=volume(t)
  const before={...env}
  assert.throws(()=>volumeReadToken(env))
  assert.deepEqual(readdirSync(dir),[])
  const first=config(env)
  assert.deepEqual(env,before)
  const stat=statSync(path)
  assert.equal(stat.mode&0o7777,0o600)
  assert.equal(stat.nlink,1)
  assert.ok(first.sign!==first.admin && [first.sign,first.admin].every(k=>/^[a-f0-9]{64}$/.test(k)))
  const now=Date.now()
  const ticket=issue(first,randomUUID(),'ios',now)
  openStore(file).close()
  const second=config(env)
  assert.equal(statSync(path).ino,stat.ino)
  assert.ok(first.sign===second.sign && first.admin===second.admin)
  assert.equal(checkWrite(second,'Bearer '+ticket.token,now+1000).platform,'ios')
  checkRead(second,'Bearer '+volumeReadToken(env))
  let upstream=0
  const source=readFileSync(new URL('../../../app/api/_utils/admin.ts',import.meta.url),'utf8')
  const [admin]=JSON.parse(source.match(/SUPER_ADMIN_EMAILS\s*=\s*(\[[^\]]+\])/u)[1])
  const auth=createManagerAuth({...env,QUALITY_MANAGER_ADMINS:admin,QUALITY_TICKET_SECRET:second.sign,
    QUALITY_READ_TOKEN:second.admin},async()=>{upstream++})
  for(const key of [first.sign,first.admin]) await assert.rejects(auth.exchange('Bearer '+key),{status:401})
  assert.equal(upstream,0)
  unlinkSync(path)
  assert.throws(()=>config(env))
  assert.deepEqual(readdirSync(dir),['quality.sqlite'])
})

test('volume mode rejects every mixed, unknown or unbound configuration and leaves explicit mode unchanged',t=>{
  const {dir,file,env}=volume(t)
  for(const field of ['QUALITY_READ_TOKEN','QUALITY_TICKET_SECRET']) {
    for(const value of ['',randomUUID()]) assert.throws(()=>config({...env,[field]:value}))
  }
  const explicit={...env,QUALITY_VOLUME_SECRETS:'0',QUALITY_TICKET_SECRET:randomUUID(),QUALITY_READ_TOKEN:randomUUID()}
  assert.ok(config(explicit).admin===explicit.QUALITY_READ_TOKEN)
  assert.throws(()=>config({...explicit,QUALITY_VOLUME_SECRETS:'yes'}))
  assert.deepEqual(readdirSync(dir),[])
  config(env)
  for(const change of [{QUALITY_ENV:'prod'},{QUALITY_DB_PATH:file+'.other'}]){
    assert.throws(()=>config({...env,...change}))
    assert.throws(()=>volumeReadToken({...env,...change}))
  }
})

test('linked files, unsafe permissions, truncated, duplicate and invalid keys never rotate or leak on failure',t=>{
  const {file,path,env}=volume(t)
  const {sign,admin}=config(env)
  const original=readFileSync(path,'utf8')
  const reject=()=>assert.throws(()=>config(env),error=>![sign,admin].some(k=>error.message.includes(k)))
  chmodSync(path,0o640)
  reject()
  chmodSync(path,0o600)
  linkSync(path,path+'.other')
  reject()
  unlinkSync(path+'.other')
  symlinkSync(path,file)
  reject()
  unlinkSync(file)
  for(const text of [original.slice(0,-1),original+'x',original.replace(admin,sign),original.replace(sign,'?'.repeat(64))]){
    writeFileSync(path,text)
    reject()
    assert.ok(readFileSync(path,'utf8')===text)
  }
  unlinkSync(path)
  writeFileSync(path+'.other',original,{mode:0o600})
  symlinkSync(path+'.other',path)
  reject()
  assert.ok(readFileSync(path+'.other','utf8')===original)
})
