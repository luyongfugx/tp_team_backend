import { prisma } from "./prisma"
import { policy, teamBucket } from "./feedPageCache"
import { resources, type Context, type Layer, type Row } from "./feedResources"
import { feedInclude, mapFeed } from "../app/api/_utils/feed"
import { jsonSafe } from "../app/api/_utils/api"
import type { RequestTiming } from "./apiPerformance"
import type { Prisma } from "@prisma/client"
import { isDeepStrictEqual } from "node:util"

type Filter = Prisma.TeamFeedWhereInput & { groupID:string }
type Details = Row[]
async function photos(ctx:Context,ids:string[]) {
  const groupID=ctx.groupID
  const links=await prisma.teamFeedPhoto.findMany({
    where:{groupID,feedID:{in:ids}},
    orderBy:{sortOrder:"asc"},
    select:{feedID:true,photo:{select:{photoID:true,groupID:true,projectID:true,deletedAt:true,updatedAt:true}}}
  })
  const live=links.filter(x=>x.photo.groupID===groupID && !x.photo.deletedAt)
  const version=(x:{updatedAt:Date;projectID:number|null})=>JSON.stringify([x.updatedAt,x.projectID])
  const versions=new Map(live.map(x=>[x.photo.photoID,version(x.photo)]))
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
  for(const {feedID,photo} of live) {
    if(!byFeed.has(feedID)) byFeed.set(feedID,[])
    byFeed.get(feedID)!.push({photo:values.get(photo.photoID)})
  }
  return byFeed
}

async function hydrate(ctx:Context,where:Filter):Promise<Details> {
  const rows=await prisma.teamFeed.findMany({where,include:{
    createdBy:feedInclude.createdBy,comments:feedInclude.comments,likes:feedInclude.likes}})
  const links=await photos(ctx,rows.map(x=>x.feedID))
  return rows.map(row=>({...row,feedPhotos:links.get(row.feedID)??[]}))
}

let blocked=false
export async function loadDetails(where:Filter,userID:string,perf:RequestTiming,origin:()=>Promise<Details>):Promise<Details> {
  if(blocked || perf.fields.pageIndex!==1 || ![20,100].includes(perf.fields.pageSize??0)) return origin()
  const p=await policy()
  if(!p?.layers) return origin()
  const bucket=teamBucket(where.groupID)
  const enabled=new Set<Layer>()
  for(const layer of ["photo"] as Layer[]) {
    const n=p.layers[layer]
    if(Number.isInteger(n) && n<=10 && bucket<n) enabled.add(layer)
  }
  if(!enabled.size) return origin()
  const ctx={groupID:where.groupID,namespace:p.namespace,enabled,perf}
  let rows:Details
  try {
    rows=await perf.concurrent("hydrate",hydrate(ctx,where))
  } catch {
    ;(perf.fields.layers??={}).status="bypass"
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
