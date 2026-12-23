import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const local = fileURLToPath(new URL('../.local/', import.meta.url))
export const sha = (s) => createHash('sha256').update(s).digest('hex')
export const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
export const key = (s) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[:：]/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim()
export const clean = (s) =>
  s
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[ .]+$/, '')
export const name = (title, i) => clean(title) + ' - E' + String(i).padStart(2, '0') + '.mp4'
export const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
export function save(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file + '.tmp', JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}
export function check(ok, msg) {
  if (!ok) throw Error(msg)
}
export function config(c) {
  check(Array.isArray(c.items) && c.items.length, 'items required')
  c.root = path.resolve(c.root || path.join(local, 'downloads'))
  c.rate = c.mbps ?? Infinity
  c.workers = c.workers ?? 4
  check(
    (c.mbps == null || Number.isFinite(c.rate)) &&
      c.rate > 0 &&
      Number.isInteger(c.workers) &&
      c.workers >= 1 &&
      c.workers <= 12,
    'bad rate/workers',
  )
  const slots = new Set()
  c.items = c.items.map((item, index) => {
    const o = typeof item === 'string' ? { title: item } : { ...item }
    check(
      typeof o.title === 'string' &&
        clean(o.title) &&
        !o.title.includes('\n') &&
        !o.title.includes('://'),
      'bad title',
    )
    o.title = o.title.trim()
    o.slot = o.slot || (c.prefix || 'v') + ((c.start ?? 1) + index)
    check(
      /^[a-z][a-z0-9_-]*\d+$/i.test(o.slot) && !slots.has(o.slot.toLowerCase()),
      'invalid or duplicate slot',
    )
    slots.add(o.slot.toLowerCase())
    if (o.id) check(typeof o.id === 'string' && /^\d{1,36}$/.test(o.id), 'use quoted YC id')
    for (const k of ['count', 'first', 'last', 'tail'])
      if (o[k] != null) check(Number.isInteger(o[k]) && o[k] > 0 && o[k] <= 10000, 'invalid ' + k)
    check(!o.tail || (!o.first && !o.last), 'tail conflicts with range')
    o.dir = path.join(c.root, o.slot)
    o.key = key(o.title)
    o.identity = [o.key, o.locale || '', o.id || ''].join('|')
    return o
  })
  return c
}
export function wanted(o, total) {
  check(Number.isInteger(total) && total >= 1 && total <= 10000, 'unconfirmed count')
  const lo = o.tail ? Math.max(1, total - o.tail + 1) : o.first || 1,
    hi = o.last || total
  check(lo <= hi && hi <= total, 'invalid episode range')
  return range(lo, hi)
}
export function inventory(root) {
  const rows = []
  if (!fs.existsSync(root)) return rows
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || d.isSymbolicLink()) continue
    for (const f of fs.readdirSync(path.join(root, d.name), { withFileTypes: true })) {
      const m = f.name.match(/^(.+) - E(\d+)\.mp4$/i)
      if (m && f.isFile())
        rows.push({ slot: d.name, title: m[1], ep: +m[2], file: path.join(root, d.name, f.name) })
    }
  }
  return rows
}
export function plan(c, history, files) {
  const seen = new Set()
  return c.items.map((o) => {
    const records = history.filter(
      (r) =>
        key(r.title) === o.key &&
        (!o.id || !r.id || o.id === r.id) &&
        (!o.locale || !r.locale || r.locale === o.locale),
    )
    const same = files.filter((f) => key(f.title) === key(clean(o.title)))
    const hit = records.find((r) => {
      if (
        (o.count && r.total !== o.count) ||
        (o.id && r.id !== o.id) ||
        (o.locale && r.locale !== o.locale)
      )
        return false
      if (r.complete) return true
      if (!r.rangeOK || !r.total) return false
      const scope = wanted(o, r.total)
      return scope[0] >= r.first && scope.at(-1) <= r.last
    })
    const localSlots = [...new Set(same.map((f) => f.slot))]
    const request = JSON.stringify([o.identity, o.count, o.first, o.last, o.tail])
    const duplicate = seen.has(request)
    seen.add(request)
    let action = 'resolve'
    if (duplicate) action = 'batch-repeat'
    else if (hit && !o.redownload && c.skip !== false) action = 'history'
    else if (
      fs.existsSync(o.dir) &&
      (!fs.lstatSync(o.dir).isDirectory() ||
        fs.lstatSync(o.dir).isSymbolicLink() ||
        fs
          .readdirSync(o.dir)
          .some(
            (f) =>
              !same.some(
                (x) => x.slot.toLowerCase() === o.slot.toLowerCase() && path.basename(x.file) === f,
              ),
          ))
    )
      action = 'occupied'
    else if (localSlots.some((s) => s.toLowerCase() !== o.slot.toLowerCase()) && !o.redownload)
      action = 'other-slot'
    return { title: o.title, slot: o.slot, action, localSlots, existing: same.length, records }
  })
}
export function probe(file, sub) {
  const info = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-count_packets',
        '-show_entries',
        'format=duration:stream=codec_type,nb_read_packets:stream_tags=language',
        '-of',
        'json',
        file,
      ],
      { windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  )
  const seconds = Number(info.format?.duration)
  check(
    seconds > 0 &&
      ['video', 'audio'].every((k) =>
        info.streams.some((x) => x.codec_type === k && +x.nb_read_packets > 0),
      ),
    'missing audio/video',
  )
  if (sub)
    check(
      info.streams.some(
        (x) => x.codec_type === 'subtitle' && x.tags?.language === sub && +x.nb_read_packets > 0,
      ),
      'subtitle missing',
    )
  return seconds
}
export async function hash(file) {
  const h = createHash('sha256')
  for await (const b of fs.createReadStream(file)) h.update(b)
  return h.digest('hex')
}
export async function verify(o, total, files) {
  const scope = wanted(o, total),
    missing = [],
    bad = [],
    duplicates = [],
    hashes = new Map()
  const rows = files.filter(
    (f) => f.slot.toLowerCase() === o.slot.toLowerCase() && key(f.title) === key(clean(o.title)),
  )
  let bytes = 0
  for (const i of scope) {
    const hits = rows.filter((f) => f.ep === i)
    if (!hits.length) {
      missing.push(i)
      continue
    }
    if (hits.length !== 1) {
      duplicates.push(i)
      continue
    }
    const file = hits[0].file
    try {
      const sec = probe(file, o.sub)
      if (o.durations?.[i]) check(Math.abs(sec - o.durations[i]) <= 2, 'duration mismatch')
      const digest = await hash(file)
      if (hashes.has(digest)) {
        duplicates.push([hashes.get(digest), i])
        continue
      }
      hashes.set(digest, i)
      bytes += fs.statSync(file).size
    } catch {
      bad.push(i)
    }
  }
  return {
    slot: o.slot,
    title: o.title,
    locale: o.locale,
    id: o.id,
    total,
    first: scope[0],
    last: scope.at(-1),
    valid: hashes.size,
    bytes,
    missing,
    bad,
    duplicates,
    complete: hashes.size === total,
    rangeOK: hashes.size === scope.length,
    date: new Date().toISOString(),
  }
}
