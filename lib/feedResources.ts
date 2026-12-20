import { createHash } from "node:crypto"
import { cacheCommand } from "./feedRedis"
import type { RequestTiming } from "./apiPerformance"

export type Layer = "photo" | "base" | "user" | "comments" | "likes"
export type Context = {
  groupID:string; namespace:string; enabled:Set<Layer>; perf:RequestTiming
}
export type Row = Record<string, unknown>
const hash = (s:string) => createHash("sha256").update(s).digest("base64url")
const encode = (v:unknown) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? Number(x) : x)

// Keep below the shared Redis client's queue limit. Each slice is auto-pipelined.
async function pipeline<T>(items:string[], command:(key:string)=>Promise<T>) {
  const result:T[]=[]
  for(let i=0;i<items.length;i+=32) {
    const batch=await Promise.all(items.slice(i,i+32).map(command))
    if(batch.some(x=>x===undefined)) throw Error("redis bypass")
    result.push(...batch)
  }
  return result
}

export async function resources<T>(
  ctx:Context, layer:Layer, versions:Map<string,string>,
  fetchRows:(ids:string[])=>Promise<Map<string,T>>
):Promise<Map<string,T>> {
  const ids=[...versions.keys()]
  if(!ids.length) return new Map()
  if(!ctx.enabled.has(layer)) return fetchRows(ids)
  if(ids.length>800) throw Error("oversize")
  const keys=ids.map(id=>"tp:feed:"+ctx.namespace+":v2:"+layer+":"+
    hash(JSON.stringify([ctx.groupID,id,versions.get(id)])))
  const result=new Map<string,T>()
  const missing:string[]=[]
  const raw=await ctx.perf.concurrent(layer+"Read",pipeline(keys,key=>cacheCommand(c=>c.get(key))))
  raw.forEach((value,i)=>{
    if(value==null) { missing.push(ids[i]); return }
    const sep=value.indexOf(".")
    const body=value.slice(sep+1)
    if(sep<0 || hash(keys[i]+body)!==value.slice(0,sep)) throw Error("invalid cache")
    result.set(ids[i],JSON.parse(body))
  })
  const fields=ctx.perf.fields.layers ??= {}
  fields[layer]=result.size+"/"+ids.length
  if(!missing.length) return result
  const loaded=await ctx.perf.concurrent(layer+"SQL",fetchRows(missing))
  const writes=new Map<string,string>()
  ids.forEach((id,i)=>{
    if(result.has(id)) return
    const row=loaded.get(id)
    if(row===undefined) throw Error("resource changed")
    result.set(id,row)
    const body=encode(row)
    if(Buffer.byteLength(body)<=32768) writes.set(keys[i],hash(keys[i]+body)+"."+body)
  })
  await ctx.perf.concurrent(layer+"Write",pipeline([...writes.keys()],key=>
    cacheCommand(c=>c.set(key,writes.get(key)!,{EX:layer==="user"?600:60,NX:true}))))
  return result
}
