const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const vm = require('node:vm'), ts = require('typescript')
function load(path, deps = {}, env = {}) {
  const exports = {}
  vm.runInNewContext(ts.transpileModule(readFileSync(require.resolve(path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, require: name => { if (name.startsWith('./') && !deps[name]) throw Error('Unmocked dependency '+name); return deps[name] ?? require(name) },
    process: { env }, Buffer, AbortSignal, AbortController, Response, Request, console, fetch: () => { throw Error('Unexpected network') }, setInterval, clearInterval })
  return exports
}
const lib = load('../lib/logo-generation.ts')
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
function fixture() {
  const rows = new Map(), assets = new Map(); let gate = { id:1, revision:0, count:0, windowStart:new Date() }, chain = Promise.resolve()
  const match = (r, where) => Object.entries(where ?? {}).every(([key, value]) => {
    const actual = r[key]
    if (value && typeof value === 'object') {
      if ('in' in value) return value.in.includes(actual)
      if ('not' in value) return actual !== value.not
      if ('lt' in value) return actual != null && Number(actual) < Number(value.lt)
      if ('gt' in value) return actual != null && Number(actual) > Number(value.gt)
    }
    return actual === value
  })
  const patch = (r, data) => { for (const [k,v] of Object.entries(data)) if (v !== undefined) r[k] = v && typeof v === 'object' && 'increment' in v ? r[k]+v.increment : v; return {...r} }
  const prisma = {
    aILogoJobGate: { update: async q => patch(gate,q.data) },
    aILogoJob: {
      findUnique: async q => rows.get(q.where.id) ?? null,
      findFirst: async q => [...rows.values()].find(r => match(r,q.where)) ?? null,
      findMany: async q => [...rows.values()].filter(r => match(r,q.where)).slice(0,q.take ?? Infinity),
      count: async q => [...rows.values()].filter(r => match(r,q.where)).length,
      create: async q => { const r={createdAt:new Date(),errorCode:null,resultSHA:null,resultBytes:null,leaseToken:null,leaseUntil:null,...q.data};rows.set(r.id,r);return {...r} },
      update: async q => patch(rows.get(q.where.id),q.data),
      updateMany: async q => { let count=0; for (const r of rows.values()) if(match(r,q.where)){patch(r,q.data);count++} return {count} },
      deleteMany: async q => {for(const r of rows.values())if(match(r,q.where))rows.delete(r.id)},
    },
    $transaction: fn => {const result=chain.then(()=>fn(prisma));chain=result.catch(()=>{});return result},
  }
  const storage = {
    assertLogoStorageConfigured: () => {},
    uploadLogoAsset: async key => { const a={key,sha256:'b'.repeat(64),bytes:2048};assets.set(key,a);return a },
    recoverLogoAsset: async key => assets.get(key) ?? null,
    deleteLogoAsset: async key => {assets.delete(key)},
    signedLogoAsset: async a => ({url:'https://test.cos.ap-test.myqcloud.com/'+a.key+'?signed=temporary',sha256:a.sha256,byte_length:a.bytes}),
  }
  const api = load('../lib/ai-logo-jobs.ts', {'./prisma':{prisma},'./logo-generation':lib,'./ai-logo-cos':storage})
  return {api,rows,assets,prisma,storage, resetRate:()=>{gate.windowStart=new Date(0)}}
}
const input = JSON.stringify({prompt:'yellow 3D logo',background:'transparent'})
test('owner credentials, request bounds and ID validation precede admission', async()=>{
  const {api}=fixture()
  assert.throws(()=>api.ownerHash(new Request('http://local')), {status:401})
  const token='a'.repeat(64), owner=api.ownerHash(new Request('http://local',{headers:{'X-Logo-Owner':token}}))
  assert.notEqual(owner,token);assert.equal(owner.length,64)
  const good=new Request('http://local',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:id(1),prompt:'Hi'})})
  assert.equal((await api.readJobInput(good)).id,id(1))
  const huge=new Request('http://local',{method:'POST',headers:{'Content-Type':'application/json'},body:' '.repeat(256*1024+1)})
  await assert.rejects(api.readJobInput(huge),{status:413})
  assert.throws(()=>api.jobID('../private'),{status:400})
})
test('lost submission replies deduplicate by owner, ID and input; wrong owners cannot claim results',async()=>{
  const {api,rows}=fixture()
  await api.createJob('owner',id(1),input)
  const replies=await Promise.all(Array.from({length:10},()=>api.createJob('owner',id(1),input)))
  assert.equal(rows.size,1);assert(replies.every(r=>r.status==='QUEUED'))
  await assert.rejects(api.createJob('other',id(1),input),{status:404})
  await assert.rejects(api.getJob('other',id(1)),{status:404})
  await assert.rejects(api.createJob('owner',id(1),input+' '),{status:409})
})
test('admission rate limit is shared across owners and concurrent submissions',async()=>{
  const {api}=fixture()
  const results=await Promise.allSettled(Array.from({length:7},(_,i)=>api.createJob('owner-'+i,id(i),input)))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,3)
  assert(results.filter(r=>r.status==='rejected').every(r=>r.reason.status===429))
})
test('independent worker generates once; polling reissues signed COS URLs without generating',async()=>{
  const {api,rows}=fixture();await api.createJob('owner',id(1),input)
  let calls=0
  await api.runLogoJobOnce(async()=>{calls++;return {image:{base64:'test'}}})
  const a=await api.getJob('owner',id(1)),b=await api.getJob('owner',id(1))
  assert.equal(a.status,'READY');assert(a.result.url.includes('?signed='));assert.equal(a.result.sha256,'b'.repeat(64))
  assert.equal(rows.get(id(1)).inputJSON,null);assert.equal(calls,1);assert.equal(b.id,a.id)
  assert.equal(await api.runLogoJobOnce(async()=>{throw Error('duplicate generation')}),false)
})
test('two worker replicas cannot claim the same job',async()=>{
  const {api}=fixture();await api.createJob('owner',id(1),input)
  let release,calls=0;const provider=()=>{calls++;return new Promise(r=>release=r)}
  const a=api.runLogoJobOnce(provider)
  await new Promise(r=>setTimeout(r,20))
  assert.equal(await api.runLogoJobOnce(provider),false)
  release({image:{base64:'test'}});await a;assert.equal(calls,1)
})
test('cancellation wins over a late result, and the orphaned COS object is removed',async()=>{
  const {api,assets}=fixture();await api.createJob('owner',id(1),input)
  let release;const worker=api.runLogoJobOnce(()=>new Promise(r=>release=r))
  await new Promise(r=>setTimeout(r,20));await api.cancelJob('owner',id(1))
  release({image:{base64:'test'}});await worker
  assert.equal((await api.getJob('owner',id(1))).status,'CANCELLED');assert.equal(assets.size,0)
})
test('worker crash after COS upload is recovered without a second provider request',async()=>{
  const {api,rows,storage}=fixture();await api.createJob('owner',id(1),input)
  const row=rows.get(id(1));Object.assign(row,{status:'RUNNING',leaseToken:'old',leaseUntil:new Date(0)})
  await storage.uploadLogoAsset(row.objectKey)
  await api.runLogoJobOnce(()=>{throw Error('Must not regenerate')})
  assert.equal((await api.getJob('owner',id(1))).status,'READY')
})
test('unknown billed outcomes are terminal and never automatically regenerated',async()=>{
  const {api,rows}=fixture();await api.createJob('owner',id(1),input)
  Object.assign(rows.get(id(1)),{status:'RUNNING',leaseToken:'old',leaseUntil:new Date(0)})
  await api.runLogoJobOnce(()=>{throw Error('Must not regenerate')})
  assert.equal((await api.getJob('owner',id(1))).error_code,'WORKER_INTERRUPTED')
})
test('expiry stops URL issuance and removes only the job COS asset',async()=>{
  const {api,rows,assets,storage}=fixture();await api.createJob('owner',id(1),input)
  const row=rows.get(id(1));row.status='READY';row.expiresAt=new Date(Date.now()-1000)
  await storage.uploadLogoAsset(row.objectKey);assets.set('unrelated',{key:'unrelated'})
  assert.equal((await api.getJob('owner',id(1))).status,'EXPIRED')
  await api.expireLogoJobs();assert.equal(assets.size,1);assert(assets.has('unrelated'));assert.equal(row.status,'EXPIRED')
})


test('COS uploads are private, signed for 15 minutes and reject foreign cleanup paths', async()=>{
  const calls=[], store=new Map()
  class FakeCOS {
    putObject(params, cb) { calls.push(params);store.set(params.Key,params);cb(null,{}) }
    getObjectUrl(params) { assert.equal(params.Expires,900);assert.equal(params.Sign,true);return 'https://private.cos.test.myqcloud.com/'+params.Key }
    headObject(params,cb) { const p=store.get(params.Key); if(!p)return cb({statusCode:404});cb(null,{headers:{...p.Headers,'content-length':String(p.Body.length)}}) }
    deleteObject(params,cb) { store.delete(params.Key);cb(null,{}) }
  }
  const cos=load('../lib/ai-logo-cos.ts',{'cos-nodejs-sdk-v5':FakeCOS,'./logo-generation':lib},
    {AI_LOGO_COS_BUCKET:'private',AI_LOGO_COS_REGION:'ap-test',AI_LOGO_COS_SECRET_ID:'test',AI_LOGO_COS_SECRET_KEY:'test'})
  const image=await require('sharp')({create:{width:512,height:512,channels:4,background:{r:255,g:220,b:0,alpha:0.5}}}).png().toBuffer()
  const key='timeprint_ai_logo/jobs/'+id(1)+'.png'
  const asset=await cos.uploadLogoAsset(key,image.toString('base64'))
  assert.equal(calls[0].ACL,'private');assert.equal(calls[0].ContentType,'image/png');assert.equal(asset.bytes,image.length)
  assert.equal((await cos.recoverLogoAsset(key)).sha256,asset.sha256)
  const signed = await cos.signedLogoAsset(asset)
  assert(signed.url.startsWith('https://'));assert.equal(signed.width,512);assert.equal(signed.height,512)
  const legacyImage=await require('sharp')({create:{width:1024,height:1024,channels:4,background:{r:255,g:220,b:0,alpha:0.5}}}).png().toBuffer()
  const largeAsset=await cos.uploadLogoAsset(key,legacyImage.toString('base64'))
  assert.equal((await cos.signedLogoAsset(largeAsset)).width,1024)
  assert.equal(calls.length,2)
  const legacySHA=require('node:crypto').createHash('sha256').update(legacyImage).digest('hex')
  store.set(key,{...calls[0],Body:legacyImage,Headers:{'x-cos-meta-sha256':legacySHA}})
  const legacy = await cos.signedLogoAsset({key,sha256:legacySHA,bytes:legacyImage.length})
  assert.equal(legacy.width,1024);assert.equal(legacy.height,1024)
  await assert.rejects(cos.deleteLogoAsset('unrelated/other.png'))
  assert.equal(store.size,1);await cos.deleteLogoAsset(key);assert.equal(store.size,0)
  await assert.rejects(cos.uploadLogoAsset(key,Buffer.from('not a png').toString('base64')))
})


test('cancel before a delayed POST leaves a tombstone and never generates',async()=>{
  const {api}=fixture()
  assert.equal((await api.cancelJob('owner',id(1))).status,'CANCELLED')
  assert.equal((await api.createJob('owner',id(1),input)).status,'CANCELLED')
  assert.equal(await api.runLogoJobOnce(()=>{throw Error('Cancelled submission generated')}),false)
  await assert.rejects(api.createJob('other',id(1),input),{status:404})
})

 test('task normalization retains legacy hashes and includes explicit small output size', async()=>{
  const {api}=fixture()
  const read=body=>api.readJobInput(new Request('http://local',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:id(9),prompt:'logo',...body})}))
  const legacy=await read({}), explicitLarge=await read({size:'1024x1024'}),small=await read({size:'512x512'})
  assert.equal(legacy.inputJSON,JSON.stringify({prompt:'logo',background:'transparent'}))
  assert.equal(explicitLarge.inputJSON,legacy.inputJSON)
  assert.equal(JSON.parse(small.inputJSON).size,'512x512')
  await api.createJob('owner',id(9),small.inputJSON)
  await assert.rejects(api.createJob('owner',id(9),legacy.inputJSON),{code:'REQUEST_CONFLICT'})
 })
