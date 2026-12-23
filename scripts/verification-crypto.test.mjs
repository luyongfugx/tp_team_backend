import assert from 'node:assert/strict'
import {test} from 'node:test'
import {decodePhotoJSON} from '../lib/verificationCrypto.ts'

const source = {version:2,kid:7,iv:'q5WKytXWcLVZHMlk',data:'2Sj9k9MJreYA7kC7/+mbZVISnNTp',tag:'jiPgPJ+R5mk51/N/jj3C5Q=='}
const result = {version:2,kid:7,iv:'MSHIydUUydfiI+of',data:'SLZPVAiui5tdcipRnmk4CgHyyMJt',tag:'omyXJiwlDIzLowxJNMGRiQ=='}
const read = (record, path='ABCDEFGHIJKL.json') => decodePhotoJSON(Buffer.from(JSON.stringify(record)), path)
process.env.VERIFICATION_AES_KEY_7 = Buffer.from(Array.from({length:32}, (_,i)=>i)).toString('base64')

test('supports legacy and both encrypted COS records', () => {
  assert.equal(read({ok:true}).encryption.version,1)
  assert.equal(read(source).document.text,'跨端📷')
  assert.equal(read(result, 'prefix/ABCDEFGHIJKL_verified.json').document.text,'跨端📷')
})
test('no fallback after failure', () => {
  for (const record of [result,{...source,tag:'abc'},{...source,kid:0},{version:2},{kid:7}]) assert.throws(()=>read(record))
  assert.throws(()=>read(source,'ABCDEFGHIJKZ.json'))
})
