const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
function load(path, deps = {}) {
  const exports = {}
  vm.runInNewContext(ts.transpileModule(readFileSync(require.resolve(path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, require: name => deps[name] ?? require(name), process, Buffer, AbortSignal, Response, console, fetch })
  return exports
}
const lib = load('../lib/logo-generation.ts')
const env = { OPENAI_API_KEY: 'test-secret' }
const input = lib.parseLogoInput({ prompt: '  咖啡店 logo  ', size:'512x512' })
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const success = async () => Response.json({ data: [{ b64_json: (await require('sharp')({create:{width:816,height:816,channels:4,background:{r:0,g:100,b:200,alpha:0.5}}}).png().toBuffer()).toString('base64') }] })
test('validates prompt, background and malformed inputs', () => {
  for (const body of [null, [], {}, {prompt: ''}, {prompt: 2}, {prompt:'x'.repeat(4001)}, {prompt:'x',background:'invalid'}]) assert.throws(() => lib.parseLogoInput(body), {code:'INVALID_INPUT'})
  assert.equal(input.prompt, '咖啡店 logo')
  assert.equal(input.background, 'transparent')
})
test('sends fixed cost parameters and hashed user, returns PNG', async () => {
  let calls = 0
  const result = await lib.generateLogo(input, 'user-email@example.com', {env, fetch: async (url, init) => {
    calls++
    assert.equal(url, 'https://api.openai.com/v1/images/generations')
    const body = JSON.parse(init.body)
    assert.equal(body.n, 1)
    assert.equal(body.quality, 'low')
    assert.equal(body.size, '816x816')
    assert.equal(body.output_format, 'png')
    assert.match(body.safety_identifier, /^[a-f0-9]{64}$/)
    assert.equal(init.headers.Authorization, 'Bearer test-secret')
    return success()
  }})
  assert.equal(calls, 1)
  const outputMetadata = await require('sharp')(Buffer.from(result.image.base64,'base64')).metadata()
  assert.equal(outputMetadata.width,512);assert.equal(outputMetadata.height,512);assert.equal(outputMetadata.hasAlpha,true)
  assert.equal(result.image.width, 512)
  assert.equal(result.image.height, 512)
})
test('maps quota errors separately from rate limits and hides upstream secrets', async () => {
  for (const [status, error, code, retryable] of [
    [429,{code:'insufficient_quota'},'OPENAI_QUOTA_EXCEEDED',false],
    ...['credit_balance_exhausted','project_spend_limit_exceeded','organization_spend_limit_exceeded','organization_usage_limit_exceeded','billing_hard_limit_reached'].map(code => [429,{code},'OPENAI_QUOTA_EXCEEDED',false]),
    [429,{type:'insufficient_quota'},'OPENAI_QUOTA_EXCEEDED',false],
    [429,{code:'slow_down'},'OPENAI_RATE_LIMITED',true],
    [401,{},'OPENAI_AUTH_ERROR',false], [403,{},'OPENAI_ACCESS_DENIED',false], [404,{},'OPENAI_ACCESS_DENIED',false],
    [400,{code:'moderation_blocked'},'CONTENT_REJECTED',false],
    [400,{code:'content_policy_violation'},'CONTENT_REJECTED',false],
    [500,{},'OPENAI_UNAVAILABLE',true], [503,{},'OPENAI_UNAVAILABLE',true], [400,{},'OPENAI_REQUEST_FAILED',false],
  ]) {
    let calls = 0
    await assert.rejects(lib.generateLogo(input, 'u', {env, fetch: async () => {
      calls++
      return Response.json({error:{...error,message:'sensitive upstream text'}},{status,headers:{'Retry-After':'12'}})
    }}), e => e.code === code && e.retryable === retryable && !e.message.includes('sensitive'))
    assert.equal(calls, 1)
  }
})
test('handles missing key, invalid image/JSON, network and cancellation', async () => {
  await assert.rejects(lib.generateLogo(input,'u',{env:{}, fetch: () => {throw Error('must not call')}}),{code:'LOGO_NOT_CONFIGURED'})
  for (const response of [Response.json({}),Response.json({data:[{b64_json:'garbage'}]}),new Response('<html>bad gateway</html>')]) {
    await assert.rejects(lib.generateLogo(input,'u',{env,fetch:async()=>response}),{code:'OPENAI_INVALID_RESPONSE'})
  }
  await assert.rejects(lib.generateLogo(input,'u',{env,fetch:async()=>{throw Error('secret')}}),{code:'OPENAI_NETWORK_ERROR'})
  await assert.rejects(lib.generateLogo(input,'u',{env,signal:AbortSignal.abort(),fetch:async(_,init)=>{init.signal.throwIfAborted()}}),{code:'REQUEST_CANCELLED'})
})
test('timeout includes response body consumption', async () => {
  await assert.rejects(lib.generateLogo(input,'u',{env:{...env,OPENAI_LOGO_TIMEOUT_MS:'1000'},fetch:async(_,init)=>({ok:true,json:()=>new Promise((_,reject)=> {
    const timer=setTimeout(()=>reject(Error('test guard')),2000)
    init.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(init.signal.reason)},{once:true})
  })})}),{code:'OPENAI_TIMEOUT'})
})
test('limits per-user and global concurrency, releases once, resets window', () => {
  const acquire = lib.createLogoLimiter()
  const release = acquire('a',0)
  assert.throws(()=>acquire('a',1),{code:'LOGO_BUSY'})
  const others = ['b','c','d'].map(id=>acquire(id,0))
  assert.throws(()=>acquire('e',1),{code:'LOGO_BUSY'})
  release(); release(); others.forEach(fn=>fn())
  acquire('a',2)(); acquire('a',3)()
  assert.throws(()=>acquire('a',4),{code:'LOGO_RATE_LIMITED'})
  acquire('a',60000)()
})
function route(generate = lib.generateLogo) {
  return load('../app/api/logo/generate/route.ts', {'@/lib/logo-generation':{...lib,generateLogo:generate}}).POST
}
const req = (body, headers = {'content-type':'application/json'}) => new Request('http://localhost/api/logo/generate',{method:'POST',headers,body})
test('route validates JSON and byte limits before generation', async () => {
  let calls=0
  const handler=route(async()=>{calls++;return {}})
  for (const [body,status,headers] of [['{',400],['null',400],['[]',400],[JSON.stringify({prompt:'x'.repeat(33000)}),413],['{}',415,{}]]) {
    assert.equal((await handler(req(body,headers))).status,status)
  }
  assert.equal(calls,0)
})
test('anonymous route succeeds without Authorization and returns stable errors, retry headers, no cache', async () => {
  let calls=0
  const handler=route(async()=>{if(++calls===1)throw new lib.LogoError('OPENAI_RATE_LIMITED','繁忙',429,true,12);return {image:{base64:png}}})
  const first=await handler(req('{"prompt":"logo"}'))
  assert.equal(first.status,429)
  assert.equal(first.headers.get('retry-after'),'12')
  assert.equal((await first.json()).code,'OPENAI_RATE_LIMITED')
  const second=await handler(req('{"prompt":"logo"}'))
  assert.equal(second.status,200)
  assert.equal(second.headers.get('cache-control'),'no-store')
  assert.equal((await second.json()).image.base64,png)
})

test('optional image accepts null and rejects malformed base64 and oversized data', () => {
  assert.equal(lib.parseLogoInput({prompt:'logo',image:null}).image,undefined)
  for(const image of ['',123,{},'data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,abcd!', 'data:image/png;base64,abc']) {
    assert.throws(()=>lib.parseLogoInput({prompt:'logo',image}),{code:'INVALID_IMAGE'})
  }
  assert.throws(()=>lib.parseLogoInput({prompt:'logo',image:'data:image/png;base64,'+Buffer.alloc(lib.MAX_LOGO_IMAGE_BYTES+1).toString('base64')}),{code:'IMAGE_TOO_LARGE'})
})

test('PNG, JPEG and WebP reference images use edits with preserved prompt and background', async () => {
  const sharp=require('sharp')
  for(const format of ['png','jpeg','webp']) {
    const bytes=await sharp({create:{width:16,height:16,channels:3,background:'#00aa55'}}).toFormat(format).toBuffer()
    const image=`data:image/${format};base64,${bytes.toString('base64')}`
    const result=await lib.generateLogo(lib.parseLogoInput({prompt:'change to blue',background:'opaque',image,size:'512x512'}),'public-logo',{env,fetch:async(url,init)=>{
      assert.equal(url,'https://api.openai.com/v1/images/edits')
      const body=JSON.parse(init.body)
      assert.deepEqual(body.images,[{image_url:image}])
      assert.match(body.prompt,/change to blue/)
      assert.match(body.prompt,/supplied image/)
      assert.equal(body.background,'opaque')
      assert.equal(body.quality,'low')
      assert.equal(body.size,'816x816')
      assert.equal(body.n,1)
      return success()
    }})
    const outputMetadata=await sharp(Buffer.from(result.image.base64,'base64')).metadata()
    assert.equal(outputMetadata.width,512);assert.equal(outputMetadata.height,512)
  }
})

test('invalid, truncated, mismatched and oversized pixel images never reach OpenAI', async () => {
  const sharp=require('sharp')
  const bytes=await sharp({create:{width:16,height:16,channels:3,background:'#00aa55'}}).png().toBuffer()
  const large=await sharp({create:{width:4001,height:4000,channels:3,background:'#00aa55'}}).png().toBuffer()
  for(const image of ['data:image/png;base64,aGVsbG8=',`data:image/jpeg;base64,${bytes.toString('base64')}`,`data:image/png;base64,${bytes.subarray(0,45).toString('base64')}`,`data:image/png;base64,${large.toString('base64')}`]) {
    await assert.rejects(lib.generateLogo(lib.parseLogoInput({prompt:'logo',image}),'u',{env,fetch:()=>{assert.fail('must not call upstream')}}),{code:'INVALID_IMAGE'})
  }
})

test('route forwards optional image and rejects actual oversized bodies without Content-Length', async () => {
  let calls=0
  const handler=route(async input=>{calls++;assert.equal(input.image,`data:image/png;base64,${png}`);return {image:{base64:png}}})
  const imageRequest=req(JSON.stringify({prompt:'logo',image:`data:image/png;base64,${png}`}))
  assert.equal((await handler(imageRequest)).status,200)
  const tooLarge=await handler(req(JSON.stringify({prompt:'logo',image:'x'.repeat(lib.MAX_LOGO_REQUEST_BYTES)})))
  assert.equal(tooLarge.status,413)
  assert.equal((await tooLarge.json()).code,'INPUT_TOO_LARGE')
  assert.equal(calls,1)
})

test('edit requests preserve billing error mapping without retries', async () => {
  const bytes=await require('sharp')({create:{width:16,height:16,channels:3,background:'#00aa55'}}).png().toBuffer()
  let calls=0
  await assert.rejects(lib.generateLogo(lib.parseLogoInput({prompt:'logo',image:`data:image/png;base64,${bytes.toString('base64')}`}), 'u',{env,fetch:async()=>{calls++;return Response.json({error:{code:'credit_balance_exhausted'}},{status:429})}}),{code:'OPENAI_QUOTA_EXCEEDED'})
  assert.equal(calls,1)
})

test('HTTP and HTTPS image URLs are passed unchanged only to OpenAI edits', async () => {
  for (const image of ['http://images.example.com/logo.png','https://cdn.example.com/image?signature=a%2Bb%2Fc&expires=2000000000']) {
    let calls=0
    await lib.generateLogo(lib.parseLogoInput({prompt:'make it blue',background:'opaque',image,size:'512x512'}),'u',{env,fetch:async(url,init)=>{
      calls++
      assert.equal(url,'https://api.openai.com/v1/images/edits')
      const body=JSON.parse(init.body)
      assert.equal(body.images[0].image_url,image)
      assert.equal(body.background,'opaque')
      assert.equal(body.quality,'low')
      assert.equal(body.size,'816x816')
      return success()
    }})
    assert.equal(calls,1)
  }
})
test('rejects malformed, unsupported, credential-bearing and oversized image URLs', () => {
  for(const image of ['https://','https://bad host/image.png','file:///tmp/image.png','ftp://example.com/a.png','https://user:pass@example.com/a.png','https://example.com/a.png#fragment','https://example.com/'+ 'x'.repeat(8192)]) {
    assert.throws(()=>lib.parseLogoInput({prompt:'logo',image}),{code:'INVALID_IMAGE'})
  }
})
test('unreadable upstream image URLs return actionable sanitized errors', async () => {
  await assert.rejects(lib.generateLogo(lib.parseLogoInput({prompt:'logo',image:'https://example.com/a.png?secret=private'}),'u',{env,fetch:async()=>Response.json({error:{code:'invalid_image_url',message:'secret=private'}},{status:400})}),e=>e.code==='INVALID_IMAGE' && e.status===400 && !e.message.includes('secret'))
})
test('anonymous HTTP route accepts an optional remote image URL', async () => {
  const image='https://example.com/logo.png'
  const response=await route(async input=>{assert.equal(input.image,image);return {image:{base64:png}}})(req(JSON.stringify({prompt:'logo',image})))
  assert.equal(response.status,200)
})

test('resizing preserves opaque, transparent and semitransparent pixels', async () => {
  const sharp = require('sharp')
  for (const alpha of [1, 0, 0.5]) {
    const source = await sharp({create:{width:816,height:816,channels:4,background:{r:50,g:100,b:200,alpha}}}).png().toBuffer()
    const original = await sharp(source).stats()
    const result = await lib.generateLogo(lib.parseLogoInput({prompt:'logo',background:alpha===1?'opaque':'transparent',size:'512x512'}),'u',{
      env,fetch:async()=>Response.json({data:[{b64_json:source.toString('base64')}]})
    })
    const output = sharp(Buffer.from(result.image.base64,'base64'))
    const metadata = await output.metadata(), stats = await output.stats()
    assert.equal(metadata.width,512);assert.equal(metadata.height,512)
    assert.equal(stats.isOpaque,original.isOpaque)
    assert.equal(stats.channels[3].min,original.channels[3].min)
    assert.equal(stats.channels[3].max,original.channels[3].max)
  }
})

 test('legacy requests default to 1024px and invalid sizes fail before generation', async () => {
  for(const size of [undefined,'1024x1024']) {
    const input=lib.parseLogoInput({prompt:'logo',size})
    assert.equal(JSON.stringify(input),JSON.stringify(lib.parseLogoInput({prompt:'logo'})))
    const result=await lib.generateLogo(input,'legacy',{env,fetch:async(_,init)=>{
      assert.equal(JSON.parse(init.body).size,'1024x1024');return success()
    }})
    assert.equal(result.image.width,1024);assert.equal(result.image.height,1024)
    const metadata=await require('sharp')(Buffer.from(result.image.base64,'base64')).metadata()
    assert.equal(metadata.width,1024);assert.equal(metadata.height,1024)
  }
  for(const size of ['256x256',512,{},''])assert.throws(()=>lib.parseLogoInput({prompt:'logo',size}),{code:'INVALID_INPUT'})
 })
