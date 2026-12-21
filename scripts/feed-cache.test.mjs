import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
const { prisma } = require("../lib/prisma.ts")
const { teamBucket, pageKey, revision, loadFeedPage } = require("../lib/feedPageCache.ts")
const { cacheCommand, closeFeedRedis } = require("../lib/feedRedis.ts")
const { createOrderedFeed } = require("../lib/feedOrder.ts")
const { bumpFeedRevision } = require("../lib/feedRevision.ts")
const { RequestTiming } = require("../lib/apiPerformance.ts")
const { POST } = require("../app/api/feed/list/route.ts")
const { POST: deleteFeed } = require("../app/api/feed/delete/route.ts")

const {feedTTL}=require("../lib/feedTTL.ts")
const targetTTL={page:180,base:600,photo:1800,user:3600,likes:300,comments:300}

test("TTL defaults, individual validation and bounded jitter", () => {
  for (const [layer, seconds] of Object.entries(targetTTL)) {
    for (const value of [undefined, null, 0, 9, -1, 15.5, "20", seconds+1, true]) {
      const fallback=feedTTL(layer, {...targetTTL,[layer]:value})
      if (layer==="page") assert.ok(fallback>=15 && fallback<=25)
      else assert.equal(fallback,layer==="user"?600:60)
    }
    for(let i=0;i<100;i++) {
      const ttl=feedTTL(layer,targetTTL)
      assert.ok(ttl>=seconds*0.95 && ttl<=seconds)
    }
  }
  assert.equal(feedTTL("likes",{likes:10,photo:-1}),10)
})

test("scope, page and revision isolate keys", () => {
  const o = {groupID:"team",pageIndex:1,pageSize:20,projectID:null,teamOnly:false}
  const key = pageKey(o,"test","1")
  assert.notEqual(key,pageKey({...o,teamOnly:true},"test","1"))
  assert.notEqual(key,pageKey({...o,projectID:1},"test","1"))
  assert.notEqual(key,pageKey(o,"test","2"))
})

test("live Redis and MySQL: shadow, canary, rollback, race, revocation, fallback", {skip:!process.env.FEED_REDIS_TEST_SOCKET}, async t => {
  const url = new URL(process.env.DATABASE_URL)
  assert.equal(url.hostname,"127.0.0.1")
  assert.equal(url.pathname,"/upload_test")
  assert.ok(url.searchParams.has("socket"))
  const dir=await mkdtemp(join(tmpdir(),"tp-cache-"))
  process.env.ERROR_LOG_FILE=join(dir,"error.log")
  const namespace=randomUUID().replaceAll("-","")
  const mode=(mode,percent)=>writeFile(join(dir,"feed-cache.json"),JSON.stringify({namespace,mode,percent,large:percent}))
  const token=randomUUID()
  const {id:userID}=await prisma.user.create({data:{}})
  let groupID=randomUUID()
  while(teamBucket(groupID)!==29) groupID=randomUUID()
  await prisma.team.create({data:{groupID,ownerID:userID,groupName:"test"}})
  t.after(async()=>{
    await prisma.team.delete({where:{groupID}})
    await prisma.teamFeedRevision.deleteMany({where:{groupID}})
    await prisma.session.deleteMany({where:{userId:userID}})
    await prisma.user.delete({where:{id:userID}})
    await prisma.$disconnect()
    closeFeedRedis()
    await rm(dir,{recursive:true,force:true})
  })
  await prisma.teamMember.create({data:{groupID,userID}})
  await prisma.session.create({data:{token,userId:userID,expiresAt:new Date(Date.now()+60000)}})
  const request=(extra={})=>new Request("http://localhost/api/feed/list",{method:"POST",headers:{authorization:"Bearer "+token},body:JSON.stringify({groupID,...extra})})
  const page=async()=>{const r=await POST(request());assert.equal(r.status,200);return r.json()}
  const o={groupID,teamOnly:false,projectID:null,pageIndex:1,pageSize:20}
  const read=async(origin=async()=>({totalCount:0,page:[]}))=>{
    const p=new RequestTiming()
    const result=await loadFeedPage(o,p,origin)
    return {result,...p.fields}
  }
  await mode("shadow",0)
  for(let i=0;i<50 && !(await cacheCommand(c=>c.ping()));i++) await new Promise(r=>setTimeout(r,20))
  assert.equal((await read()).cache,"miss")
  assert.equal((await read()).cache,"match")
  await mode("canary",10)
  assert.equal((await read()).cache,"control")
  await mode("canary",31)
  assert.equal((await read()).cache,undefined)
  await mode("canary",30)
  assert.equal((await read()).cache,"hit")
  o.pageSize=100
  assert.equal((await read()).cache,"miss")
  assert.equal((await read()).cache,"hit")
  o.pageIndex=2
  assert.equal((await read()).cache,undefined)
  o.pageIndex=1
  o.pageSize=20
  const newFeed=()=>prisma.$transaction(tx=>createOrderedFeed(tx,{groupID,createdByUserID:userID},[]))
  const first=await newFeed()
  assert.equal((await page()).list[0].feedID, first.feedID)
  assert.equal((await page()).totalCount,1)
  await assert.rejects(prisma.$transaction(async tx=>{await bumpFeedRevision(tx,groupID); throw Error("rollback")}),/rollback/)
  assert.equal(await revision(groupID),"1")
  assert.equal((await deleteFeed(request({feedID:first.feedID}))).status,200)
  assert.equal((await page()).totalCount,0)
  await prisma.$transaction(tx=>bumpFeedRevision(tx,groupID))
  const race=await read(async()=>{await newFeed();return {totalCount:0,page:[]}})
  assert.equal(race.cache,"versionChanged")
  assert.equal((await page()).totalCount,1)
  await mode("canary",0)
  assert.equal((await read()).cache,"control")
  await mode("canary",30)
  const {loadDetails}=require("../lib/feedDetails.ts")
  const {mapFeed,feedInclude}=require("../app/api/_utils/feed.ts")
  const {jsonSafe}=require("../app/api/_utils/api.ts")
  const {photoID}=await prisma.photo.create({data:{groupID,userID,timestamp:1234567891234,
    takePhotoFormatTime:"",takePhotoTimezoneID:"UTC",ossFileName:"test",mediaInfo:{imageWidth:10},lat:30.15}})
  const {feedID}=await prisma.$transaction(tx=>createOrderedFeed(tx,{groupID,createdByUserID:userID,feedType:"PHOTO"},[photoID]))
  const where={groupID,deletedAt:null,feedID:{in:[feedID]}}
  const layers={photo:30,base:30,user:30,comments:30,likes:30}
  const config=(compare,ttl=targetTTL,ns=namespace)=>writeFile(join(dir,"feed-cache.json"),
    JSON.stringify({namespace:ns,mode:"canary",percent:30,large:30,layers,compare,ttl}))
  const details=async(viewer=userID)=>{
    const p=new RequestTiming()
    Object.assign(p.fields,{pageIndex:1,pageSize:100})
    const origin=()=>prisma.teamFeed.findMany({where,include:feedInclude})
    const rows=await loadDetails(where,viewer,p,origin)
    const render=rows=>jsonSafe(rows.map(r=>mapFeed(r,viewer)))
    assert.deepEqual(render(rows),render(await origin()))
    assert.notEqual(p.fields.layers?.status,"bypass")
    return {item:render(rows)[0],stats:p.fields.layers}
  }
  // Inspect only the ephemeral Redis socket used by this integration test.
  const probe=randomUUID().replaceAll("-","")
  await config(false,targetTTL,probe)
  assert.equal((await read()).cache,"miss")
  await details()
  const key=pageKey(o,probe,await revision(groupID))
  const inspect=async()=>cacheCommand(async c=>{
    const keys=[key]
    for await(const batch of c.scanIterator({MATCH:"tp:feed:"+probe+":v2:*"})) keys.push(...batch)
    return Object.fromEntries(await Promise.all(keys.map(async k=>[k===key?"page":k.split(":")[4],await c.ttl(k)])))
  },1000)
  const actual=await inspect()
  for(const [layer,seconds] of Object.entries(targetTTL)){
    assert.ok(actual[layer]>=seconds*0.95-2 && actual[layer]<=seconds,layer+" TTL "+actual[layer])
  }
  console.log("Redis TTL seconds",actual)
  await config(false,{page:10},probe)
  assert.equal((await read()).cache,"hit")
  assert.ok((await inspect()).page>10)
  await cacheCommand(c=>c.pExpire(key,50),1000)
  await new Promise(r=>setTimeout(r,100))
  assert.equal((await read()).cache,"miss")
  assert.ok([9,10].includes((await inspect()).page))
  await config(true)
  assert.equal((await details()).stats.status,"match")
  await config(false)
  assert.equal((await details()).stats.photo,"1/1")
  assert.equal((await details()).stats.user,"1/1")
  assert.equal((await details()).stats.base,"1/1")
  await prisma.user.update({where:{id:userID},data:{userName:"New name"}})
  await prisma.teamFeed.update({where:{feedID},data:{content:"changed"}})
  assert.equal((await details()).item.createdBy.userName,"New name")
  assert.equal((await details()).item.content,"changed")
  await prisma.photo.update({where:{photoID},data:{smallURL:"new"}})
  assert.equal((await details()).item.photos[0].smallURL,"new")
  const second=await prisma.photo.create({data:{groupID,userID,timestamp:1234567891235,
    takePhotoFormatTime:"",takePhotoTimezoneID:"UTC",ossFileName:"legacy"}})
  const link=await prisma.teamFeedPhoto.create({data:{groupID,feedID,photoID:second.photoID,sortOrder:0}})
  const tied=await details()
  assert.equal(tied.stats.photo,"1/2")
  assert.equal((await details()).stats.photo,"2/2")
  assert.equal(tied.item.photos.length,2)
  await prisma.teamFeedPhoto.delete({where:{id:link.id}})
  await prisma.photo.update({where:{photoID},data:{deletedAt:new Date()}})
  assert.equal((await details()).item.photos.length,0)
  const invoke=async(path,args={})=>{
    const res=await require("../app/api/feed/"+path+"/route.ts").POST(request({feedID,...args}))
    assert.equal(res.status,200)
    return res.json()
  }
  const {commentInfo}=await invoke("comment/create",{content:"reply"})
  assert.equal((await details()).item.latestComments[0].content,"reply")
  assert.equal((await details()).stats.comments,"1/1")
  await invoke("like/create")
  assert.equal((await details()).item.likedByMe,true)
  assert.equal((await details("other")).item.likedByMe,false)
  assert.equal((await details()).stats.likes,"1/1")
  await invoke("comment/delete",{commentID:commentInfo.commentID})
  assert.equal((await details()).item.latestComments.length,0)
  await invoke("like/delete")
  assert.equal((await details()).item.likedByMe,false)
  const other=await prisma.user.create({data:{}})
  const {deleteUserData}=require("../app/api/_utils/delete.ts")
  const {bumpInteraction}=require("../lib/feedRevision.ts")
  await prisma.$transaction(async tx=>{
    await tx.teamFeedLike.create({data:{feedID,groupID,userID:other.id}})
    await tx.teamFeedComment.create({data:{feedID,groupID,userID:other.id,content:"removed"}})
    await bumpInteraction(tx,feedID,"likes")
    await bumpInteraction(tx,feedID,"comments")
  })
  assert.equal((await details()).item.latestComments.length,1)
  await prisma.$transaction(tx=>deleteUserData(tx,other))
  assert.equal((await details()).item.latestComments.length,0)
  assert.equal((await details()).item.likedUsers.length,0)
  await prisma.feedInteractionRevision.deleteMany({where:{feedID}})
  if(process.env.FEED_LAYER_BENCH==="1" || process.env.FEED_TTL_REPLAY==="1"){
    const feeds=Array.from({length:100},()=>({feedID:randomUUID(),groupID,createdByUserID:userID,feedType:"PHOTO",sortTimeMs:9999999999999n}))
    const photos=Array.from({length:400},(_,i)=>({photoID:randomUUID(),groupID,userID,timestamp:1234567891234+i,
      takePhotoFormatTime:"",takePhotoTimezoneID:"UTC",ossFileName:randomUUID(),mediaInfo:{imageWidth:10,extra:"x".repeat(512)},lat:30.15}))
    await prisma.teamFeed.createMany({data:feeds})
    await prisma.photo.createMany({data:photos})
    await prisma.teamFeedPhoto.createMany({data:photos.map(({photoID},i)=>({photoID,groupID,feedID:feeds[Math.floor(i/4)].feedID,sortOrder:i%4}))})
    await prisma.$transaction(tx=>bumpFeedRevision(tx,groupID))
    const run=async()=>{const start=performance.now();const res=await POST(request({pageSize:100}));assert.equal(res.status,200);return [await res.json(),performance.now()-start]}
    await mode("off",0)
    const [expected]=await run()
    assert.equal(expected.list.length,100)
    assert.equal(expected.list.flatMap(x=>x.photos).length,400)
    if(process.env.FEED_LAYER_BENCH==="1"){
      for(const cached of [false,true]){
        if(cached) await config(false)
        await run()
        for(const n of [1,5]){
          const times=[]
          for(let j=0;j<6;j++){
            const batch=await Promise.all(Array.from({length:n},run))
            for(const [data,ms] of batch){assert.deepEqual(data,expected);times.push(ms)}
          }
          times.sort((a,b)=>a-b)
          console.log({cached,n,median:Math.round(times[Math.floor(times.length/2)]),p95:Math.round(times[Math.floor(times.length*.95)])})
        }
      }
      await require("../lib/apiPerformance.ts").flushPerformance()
      const logs=(await require("node:fs/promises").readFile(join(dir,"feed-cache.log"),"utf8")).trim().split("\n").map(x=>JSON.parse(x)).filter(x=>x.pageSize===100)
      assert.ok(logs.some(x=>x.layers?.photo==="400/400"))
      console.log("cache stats",logs.length,logs.filter(x=>x.layers?.status==="bypass").length,logs.at(-1)?.layers)
    }
    if(process.env.FEED_TTL_REPLAY==="1"){
      // Advance only the test namespaces by the 198 s gap between two uploads.
      const cases=[{},targetTTL].map(ttl=>({ttl,ns:randomUUID().replaceAll("-","")}))
      for (const {ttl,ns} of cases) {
        await config(false,ttl,ns)
        assert.deepEqual((await run())[0],expected)
        const count=await cacheCommand(async c=>{
          const keys=[]
          for await(const batch of c.scanIterator({MATCH:"tp:feed:"+ns+":*"})) keys.push(...batch)
          const lifetimes=await Promise.all(keys.map(k=>c.ttl(k)))
          assert.ok(lifetimes.every(seconds=>seconds>0))
          await Promise.all(keys.map((k,i)=>c.expire(k,lifetimes[i]-198)))
          return keys.filter(k=>k.includes(":v2:photo:")).length
        },3000)
        assert.equal(count,400)
      }
      const more=photos.slice(0,2).map(photo=>({...photo,photoID:randomUUID(),ossFileName:randomUUID()}))
      await prisma.$transaction(async tx=>{
        await tx.photo.createMany({data:more})
        await tx.teamFeedPhoto.createMany({data:more.map(({photoID},i)=>({photoID,groupID,feedID:feeds[0].feedID,sortOrder:4+i}))})
        await bumpFeedRevision(tx,groupID)
      })
      await mode("off",0)
      const [fresh]=await run()
      assert.equal(fresh.list.flatMap(x=>x.photos).length,402)
      for(const {ttl,ns} of cases){
        await config(false,ttl,ns)
        assert.deepEqual((await run())[0],fresh)
        await require("../lib/apiPerformance.ts").flushPerformance()
        const lines=(await require("node:fs/promises").readFile(join(dir,"feed-cache.log"),"utf8")).trim().split("\n")
        const event=JSON.parse(lines.at(-1))
        console.log("198s replay",ttl.photo??60,event.cache,event.layers?.photo)
        assert.equal(event.cache,"miss")
        assert.equal(event.layers?.photo,ttl.photo?"400/402":"0/402")
      }
    }
  }
  await prisma.teamMember.deleteMany({where:{groupID,userID}})
  assert.equal((await POST(request())).status,403)
  closeFeedRedis()
  assert.equal((await read()).cache,"unavailable")
  await mode("off",0)
  assert.equal((await read()).cache,undefined)
})
