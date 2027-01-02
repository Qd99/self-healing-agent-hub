import { createHash } from 'node:crypto'
import { closeSync, createReadStream, createWriteStream, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

const capacity = JSON.parse('__CAPACITY_JSON__')
for (const [key, size] of [['SOURCE_SHA', 40], ['TREE_SHA', 40], ['BUNDLE_SHA', 64]]) {
  const value = process.env[key]
  if (typeof value !== 'string' || value.length !== size || /[^a-f0-9]/i.test(value)) {
    throw Error('Invalid ' + key)
  }
}

function limitBytes(limit, reason, hash) {
  let bytes = 0
  return new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length
      if (bytes > limit) return callback(Error(reason))
      hash?.update(chunk)
      callback(null, chunk)
    }
  })
}

const signal = globalThis.AbortSignal.timeout(capacity.transfer_seconds * 1000)
const response = await globalThis.fetch('http://10.43.32.55:8080/runtime.tgz', { redirect: 'error', signal })
if (response.status !== 200 || Number(response.headers.get('content-length')) > capacity.compressed_bytes) {
  await response.body?.cancel()
  throw Error(response.status !== 200 ? 'Package HTTP ' + response.status : 'Compressed runtime limit')
}
if (!response.body) throw Error('Missing runtime body')
const hash = createHash('sha256')
await pipeline(response.body, limitBytes(capacity.compressed_bytes, 'Compressed runtime limit', hash),
  createWriteStream('runtime.tgz', { flags: 'wx' }), { signal })
if (hash.digest('hex') !== process.env.BUNDLE_SHA.toLowerCase()) throw Error('SHA-256 mismatch')
await pipeline(createReadStream('runtime.tgz'), createGunzip(),
  limitBytes(capacity.tar_bytes, 'Expanded tar limit'), createWriteStream('runtime.tar', { flags: 'wx' }))

// tar hides PAX and GNU extension records from its listings; bound their payload separately.
const fd = openSync('runtime.tar', 'r')
try {
  const length = statSync('runtime.tar').size
  const header = Buffer.alloc(512)
  let metadataBytes = 0
  for (let offset = 0; offset < length;) {
    if (readSync(fd, header, 0, 512, offset) !== 512) throw Error('Unsafe runtime entry')
    if (header.every(byte => byte === 0)) break
    const text = header.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0'
    if (!/^[0-7]+$/.test(text)) throw Error('Unsafe runtime entry')
    const size = Number.parseInt(text, 8)
    if (!Number.isSafeInteger(size) || offset + 512 + size > length) throw Error('Unsafe runtime entry')
    const type = header[156]
    if ([103, 120, 76, 75].includes(type)) {
      metadataBytes += size
      if (metadataBytes > capacity.metadata_bytes) throw Error('Runtime metadata limit')
    } else if (![0, 48, 53].includes(type)) {
      throw Error('Unsafe runtime entry')
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
} finally {
  closeSync(fd)
}

const tarOptions = {
  encoding: 'utf8', maxBuffer: capacity.tar_bytes, timeout: capacity.transfer_seconds * 1000,
  env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }
}
function list(flags) {
  const output = execFileSync('tar', [flags, 'runtime.tar'], tarOptions)
  return output === '' ? [] : output.replace(/\n$/, '').split('\n')
}
const paths = list('-tf')
if (paths.length > capacity.entries) throw Error('Runtime entry limit')
const entries = list('-tvf')
if (!paths.length || paths.length !== entries.length) throw Error('Unsafe runtime entry')
const seen = new Set()
let runtimeBytes = 0
for (const [i, path] of paths.entries()) {
  const name = path.replace(/\/$/, '')
  const line = entries[i]
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(name) ||
      seen.has(name) || !/^[-d]/.test(line) || !line.endsWith(path) || line.includes(' link to ')) {
    throw Error('Unsafe runtime entry')
  }
  seen.add(name)
  const fields = line.slice(0, -path.length).trim().split(/\s+/)
  // GNU tar prints owner/group in one column; BSD tar prints link count, owner and group.
  const size = fields.length === 5 ? fields[2] : fields.length === 8 ? fields[4] : ''
  if (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size)) ||
      (line[0] === 'd' && Number(size) !== 0)) throw Error('Unsafe runtime entry')
  runtimeBytes += Number(size)
  if (runtimeBytes > capacity.runtime_bytes) throw Error('Runtime file limit')
}
mkdirSync('runtime')
execFileSync('tar', ['-xf', 'runtime.tar', '-C', 'runtime'], tarOptions)
