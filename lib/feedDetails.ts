import { prisma } from "./prisma"
import { policy, teamBucket } from "./feedPageCache"
import { resources, type Context, type Layer, type Row } from "./feedResources"
import { feedInclude, mapFeed } from "../app/api/_utils/feed"
import { jsonSafe } from "../app/api/_utils/api"
import type { RequestTiming } from "./apiPerformance"
import { Prisma } from "@prisma/client"
import { isDeepStrictEqual } from "node:util"

type Filter = Prisma.TeamFeedWhereInput & { groupID:string }
type Details = Row[]
class AmbiguousPhotoOrder extends Error {}
async function photos(ctx:Context,ids:string[]) {
  const groupID=ctx.groupID
  if(!ids.length) return new Map<string,Row[]>()
  const live=await prisma.$queryRaw<Array<{feedID:string;sortOrder:number;photoID:string;projectID:number|null;updatedAt:Date}>>`
    SELECT f.feedID,f.sortOrder,p.photoID,p.projectID,p.updatedAt
    FROM TeamFeedPhoto f JOIN Photo p ON p.photoID=f.photoID
    WHERE f.feedID IN (${Prisma.join(ids)}) AND f.groupID=${groupID}
      AND p.groupID=${groupID} AND p.deletedAt IS NULL
    ORDER BY f.sortOrder ASC`
  // A join can change the implicit order of equal ranks in legacy feeds.
  // Preserve the original Prisma query (including its deduplication order).
  const lastOrder=new Map<string,number>()
  for(const row of live) {
    if(lastOrder.get(row.feedID)===row.sortOrder) throw new AmbiguousPhotoOrder()
    lastOrder.set(row.feedID,row.sortOrder)
  }
  const version=(x:{updatedAt:Date;projectID:number|null})=>JSON.stringify([x.updatedAt,x.projectID])
  const versions=new Map(live.map(x=>[x.photoID,version(x)]))
  const values=await resources<Row>(ctx,"photo",versions,async missing=>{
    const rows=await prisma.photo.findMany({where:{groupID,photoID:{in:missing},deletedAt:null},
      select:{...feedInclude.feedPhotos.include.photo.select,updatedAt:true}})
    return new Map(rows.filter(r=>version(r)===versions.get(r.photoID)).map(r=>{
      const {timeInfo,mediaInfo,...fields}=r
      const t=timeInfo as Row|null, m=mediaInfo as Row|null
      return [r.photoID,{...fields,timeInfo:{timezoneAbbreviation:t?.timezoneAbbreviation},
        mediaInfo:{mediaID:m?.mediaID,imageWidth:m?.imageWidth,imageHeight:m?.imageHeight}}]
    }))
  })
  const byFeed=new Map<string,Row[]>()
  for(const {feedID,photoID} of live) {
    if(!byFeed.has(feedID)) byFeed.set(feedID,[])
    byFeed.get(feedID)!.push({photo:values.get(photoID)})
  }
  return byFeed
}

type Interaction={userID:string|null} & Row
async function interactions(ctx:Context,ids:string[]) {
  const stamps=ctx.enabled.has("comments")||ctx.enabled.has("likes")
    ? await prisma.feedInteractionRevision.findMany({where:{feedID:{in:ids}}}) : []
  const byID=new Map(stamps.map(x=>[x.feedID,x]))
  async function read(layer:"comments"|"likes") {
    const versions=new Map(ids.map(id=>[id,String(byID.get(id)?.[layer]??0)]))
    const grouped=await resources<Interaction[]>(ctx,layer,versions,async missing=>{
      const where={groupID:ctx.groupID,feedID:{in:missing}}
      const rows=layer==="comments"
        ? await prisma.teamFeedComment.findMany({where:{...where,deletedAt:null},orderBy:{createdAt:"desc"},
          select:{commentID:true,userID:true,groupID:true,feedID:true,createdAt:true,content:true}})
        : await prisma.teamFeedLike.findMany({where,orderBy:{createdAt:"desc"},select:{feedID:true,userID:true}})
      const groups=new Map<string,Interaction[]>(missing.map(id=>[id,[]]))
      for(const row of rows) groups.get(row.feedID)!.push(row)
      return groups
    })
    return ids.flatMap(id=>grouped.get(id)??[])
  }
  return {comments:await read("comments"),likes:await read("likes")}
}

async function profiles(ctx:Context,ids:string[]) {
  const where={id:{in:ids}}
  const stamps=ctx.enabled.has("user") ? await prisma.user.findMany({where,select:{id:true,updatedAt:true}}) : ids.map(id=>({id,updatedAt:null}))
  const versions=new Map(stamps.map(r=>[r.id,r.updatedAt?.toISOString()??""]))
  return resources<Row>(ctx,"user",versions,async missing=>{
    const rows=await prisma.user.findMany({where:{id:{in:missing}},select:{...feedInclude.createdBy.select,updatedAt:true}})
    return new Map(rows.filter(r=>!versions.get(r.id)||versions.get(r.id)===r.updatedAt.toISOString()).map(r=>[r.id,r]))
  })
}

async function hydrate(ctx:Context,where:Filter):Promise<Details> {
  const heads=await prisma.teamFeed.findMany({where,select:{feedID:true,updatedAt:true,createdByUserID:true,
    projectID:true,photoID:true,likeCount:true,commentCount:true}})
  const ids=heads.map(x=>x.feedID)
  if(!ids.length) return []
  const versions=new Map(heads.map(x=>[x.feedID,x.updatedAt.toISOString()]))
  const base=await resources<Row>(ctx,"base",versions,async missing=>{
    const rows=await prisma.teamFeed.findMany({where:{AND:[where,{feedID:{in:missing}}]},
      select:{feedID:true,groupID:true,feedType:true,title:true,content:true,payload:true,createdAt:true,updatedAt:true}})
    return new Map(rows.filter(x=>x.updatedAt.toISOString()===versions.get(x.feedID)).map(x=>[x.feedID,x]))
  })
  const links=await photos(ctx,ids)
  const {comments,likes}=await interactions(ctx,ids)
  const users=await profiles(ctx,[...new Set([...heads.map(x=>x.createdByUserID),
    ...comments.map(x=>x.userID),...likes.map(x=>x.userID)].filter((x):x is string=>x!==null))])
  const profile=(id:string|null)=>id?users.get(id)??null:null
  function attach(rows:Interaction[]) {
    const grouped=new Map<string,Row[]>()
    for(const row of rows) {
      const id=String(row.feedID)
      if(!grouped.has(id)) grouped.set(id,[])
      grouped.get(id)!.push({...row,user:profile(row.userID)})
    }
    return grouped
  }
  const replies=attach(comments), reactions=attach(likes)
  return heads.map(x=>({...base.get(x.feedID),...x,createdBy:profile(x.createdByUserID),
    feedPhotos:links.get(x.feedID)??[],comments:replies.get(x.feedID)??[],likes:reactions.get(x.feedID)??[]}))
}

let blocked=false
export async function loadDetails(where:Filter,userID:string,perf:RequestTiming,origin:()=>Promise<Details>):Promise<Details> {
  if(blocked || perf.fields.pageIndex!==1 || ![20,100].includes(perf.fields.pageSize??0)) return origin()
  const p=await policy()
  if(!p?.layers) return origin()
  const bucket=teamBucket(where.groupID)
  const enabled=new Set<Layer>()
  for(const layer of ["photo","base","user","comments","likes"] as Layer[]) {
    const n=p.layers[layer]
    if(Number.isInteger(n) && n<=10 && bucket<n) enabled.add(layer)
  }
  if(!enabled.size) return origin()
  const ctx={groupID:where.groupID,namespace:p.namespace,enabled,perf}
  let rows:Details
  try {
    rows=await perf.concurrent("hydrate",hydrate(ctx,where))
  } catch (err) {
    ;(perf.fields.layers??={}).status=err instanceof AmbiguousPhotoOrder?"orderBypass":"bypass"
    return origin()
  }
  if(p.mode==="shadow" || p.compare!==false) {
    const fresh=await origin()
    const view=(list:Details)=>jsonSafe(list.map(x=>mapFeed(x,userID)).sort((a,b)=>String(a.feedID).localeCompare(String(b.feedID))))
    const match=isDeepStrictEqual(view(fresh),view(rows))
    ;(perf.fields.layers??={}).status=match?"match":"mismatch"
    if(!match) blocked=true
    return fresh
  }
  return rows
}
