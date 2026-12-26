import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {baseURL,windows,readPeriod,compare} from '../scripts/review.mjs'

test('OpenAPI is generated from the server dictionaries and contains all endpoints',()=>{
  const api=JSON.parse(readFileSync(new URL('../openapi.json',import.meta.url)))
  const generated=execFileSync(process.execPath,['scripts/openapi.mjs'],{cwd:new URL('../',import.meta.url)})
  assert.deepEqual(api,JSON.parse(generated))
  assert.equal(Object.keys(api.paths).length,4)
  assert.equal(api.components.schemas.Event.oneOf.length,9)
})

test('Shanghai calendar comparisons handle Sunday, year boundary, and invalid dates',()=>{
  const {current,previous}=windows('2027-01-01',7)
  assert.equal(current.from,Date.parse('2026-12-31T16:00:00Z'))
  assert.equal(previous.to,current.from)
  assert.equal(previous.date,'2026-12-25')
  assert.throws(()=>windows('2026-02-29'))
  assert.throws(()=>windows('2026-01-01',2))
  assert.throws(()=>baseURL('http://example.org'))
  assert.throws(()=>baseURL('https://example.org?secret'))
  assert.equal(baseURL('http://127.0.0.1:18741/'),'http://127.0.0.1:18741')
})

test('export follows all pages and never treats an empty latency or camera rate as zero',async()=>{
  const get=async q=>{
    if (q.view==='summary') return {app_ready:{p90_ms:900},camera_frame:{p90_ms:null},
      camera:{black_rate:null},photo_fail:{failures:1},team_fail:{failures:0}}
    const total=q.view==='models'?502:0
    return {rows:Array.from({length:Math.min(q.limit,total-q.offset)},(_,i)=>i+q.offset),offset:q.offset,total}
  }
  const result=await readPeriod(get,windows('2026-12-26').current,{})
  assert.equal(result.models[501],501)
  assert.deepEqual(result.reasons,[])
  assert.ok(!('app_ready' in result.summary))
  assert.deepEqual(compare(result,result),{android_cold_ttid_p90_ms:null,ios_first_draw_p90_ms_range:null,camera_frame_p90_ms:null,
    black_rate_percentage_points:null,photo_fail_count:0,team_fail_count:0})
})
