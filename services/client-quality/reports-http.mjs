import { problem } from './access.mjs'

export function filters(params, now) {
  const out = { view:'summary', scope:'ready', to:now, offset:0, limit:100 }
  const options = {
    view:['summary','models','reasons','failures'], scope:['ready','prompt','all'],
    path:['ios_gl','android_gl','android_stream'], platform:['ios','android']
  }
  const seen = new Set()
  for (const [k,v] of params) {
    if (seen.has(k)) throw problem(400,'repeated_filter')
    seen.add(k)
    if (Object.hasOwn(options,k)) {
      if (!options[k].includes(v)) throw problem(400,'invalid_filter')
    } else if (['from','to','limit','offset','type_id'].includes(k)) {
      if (!/^\d{1,15}$/.test(v)) throw problem(400,'invalid_filter')
      out[k] = Number(v)
      continue
    } else if (['version','build','os_version'].includes(k)) {
      if (!/^[A-Za-z0-9_+.-]{1,40}$/.test(v)) throw problem(400,'invalid_filter')
    } else if (k==='model') {
      if (!/^[\p{L}\p{N}._,+()# -]{1,96}$/u.test(v)) throw problem(400,'invalid_filter')
    } else if (k==='format' && ['csv','json'].includes(v)) continue
    else throw problem(400,'invalid_filter')
    out[k]=v
  }
  out.from ??= out.to - 86400000
  if (out.type_id != null && (out.view !== 'failures' || ![1103,1105,1202,1503].includes(out.type_id)))
    throw problem(400,'invalid_filter')
  if (out.view==='failures' && out.limit>100) throw problem(400,'invalid_range')
  if (out.from>=out.to || out.limit<1 || out.limit>500 || out.offset>100000000)
    throw problem(400,'invalid_range')
  return out
}

function cell(value) {
  if (value == null) return ''
  if (typeof value==='number') return String(value)
  if (typeof value==='object') value=JSON.stringify(value)
  // Don't allow untrusted device labels to become spreadsheet formulas.
  const safe = /^[\s=+@-]/.test(value) ? "'"+value : value
  return '"' + safe.replaceAll('"','""') + '"'
}
export function csv(report) {
  let rows = report.rows
  if (!rows) {
    const flat={}
    for (const [key,value] of Object.entries(report)) {
      if (value && typeof value==='object') {
        for (const [k,v] of Object.entries(value)) flat[key+'.'+k]=v
      } else flat[key]=String(value)
    }
    rows=[flat]
  }
  if (!rows.length) return ''
  const keys=Object.keys(rows[0])
  return [keys,...rows.map(row=>keys.map(key=>row[key]))].map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n'
}
