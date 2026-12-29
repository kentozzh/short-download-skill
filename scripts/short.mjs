import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  config,
  check,
  local,
  read,
  save,
  inventory,
  plan,
  verify,
  wanted,
  clean,
  key,
} from './core.mjs'
import { Meter, Transport, download } from './media.mjs'
import { appendExternal, resolve, ycConfigured } from './sources.mjs'

const [cmd, filename, ...args] = process.argv.slice(2)
const emit = (obj) => console.log(JSON.stringify(obj))
const ledger = path.join(local, 'history.json')
const lock = path.join(local, 'running.lock')
const history = () => (fs.existsSync(ledger) ? read(ledger) : [])
const deps = () =>
  ['ffmpeg', 'ffprobe'].filter(
    (bin) => spawnSync(bin, ['-version'], { windowsHide: true, stdio: 'ignore' }).status !== 0,
  )
function acquire() {
  fs.mkdirSync(local, { recursive: true })
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
  } catch {
    throw Error('running.lock exists; check process before removing stale lock')
  }
  process.on('exit', () => {
    if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock)
  })
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
}
function record(r) {
  if (!r.valid) return
  const h = history().filter(
    (x) =>
      !(
        key(x.title) === key(r.title) &&
        x.id === r.id &&
        x.locale === r.locale &&
        x.first === r.first &&
        x.last === r.last &&
        (!x.complete || r.complete)
      ),
  )
  h.push(r)
  save(ledger, h)
}
async function main() {
  if (cmd === 'doctor') {
    const missing = deps()
    emit({
      node: process.version,
      missing,
      YC_configured: ycConfigured(),
      history: history().length,
      active: fs.existsSync(lock),
    })
    if (missing.length) process.exitCode = 1
    return
  }
  if (cmd === 'history') {
    emit(history())
    return
  }
  check(
    ['plan', 'resolve', 'run', 'verify', 'index'].includes(cmd) && filename,
    'usage: node scripts/short.mjs doctor|history|plan|resolve|run|verify|index [job.json] [--confirm-history "Title"]...',
  )
  const c = config(read(filename))
  // Approval is scoped to this invocation. Reusing an old job must prompt again.
  const confirmedSlots = new Set()
  const slots = new Set(c.items.map((o) => o.slot))
  for (let i = 0; i < args.length; i += 2) {
    check(
      ['resolve', 'run'].includes(cmd) && args[i] === '--confirm-history' && args[i + 1],
      'expected --confirm-history "Title" for resolve or run',
    )
    const value = args[i + 1]
    // Prefer an exact title, including commas. Keep legacy numbered lists such as v1,h2.
    const names = slots.has(value) ? [value] : value.split(',')
    for (const slot of names) {
      check(slots.has(slot) && (names.length === 1 || /^[a-z][a-z0-9_-]*\d+$/i.test(slot)), 'unknown confirmation slot')
      confirmedSlots.add(slot)
    }
  }
  if (['run', 'index'].includes(cmd)) acquire()
  const files = inventory(c.root),
    plans = plan(c, history(), files, confirmedSlots)
  if (cmd === 'plan') {
    const previous = path.join(local, 'requests.json')
    const requests = new Set(fs.existsSync(previous) ? read(previous).map(key) : [])
    for (const p of plans) emit({ ...p, previousRequest: requests.has(key(p.title)) })
    return
  }
  const offline = ['verify', 'index'].includes(cmd)
  if (cmd !== 'resolve') check(!deps().length, 'ffprobe or ffmpeg missing')
  const meter = new Meter(c.rate),
    net = new Transport(meter)
  if (!offline) setInterval(() => meter.tick(), 1000).unref()
  const result = []
  for (const [idx, o] of c.items.entries()) {
    const { slot, title } = o,
      p = plans[idx]
    let stage = 'input'
    try {
      if (!offline && p.action !== 'resolve') {
        emit(p)
        result.push(p)
        if (p.action !== 'batch-repeat') process.exitCode = 2
        continue
      }
      if (!offline) {
        stage = 'resolve'
        const r = await resolve(net, c, o)
        const summary = {
          slot,
          title,
          total: r.total,
          id: r.id,
          locale: r.locale,
          choices: r.choices,
          counts: r.counts,
          notes: r.notes,
        }
        if (!r.total) {
          emit(summary)
          result.push(summary)
          process.exitCode = 2
          continue
        }
        const scope = wanted(o, r.total)
        const present = new Set(
          files
            .filter(
              (f) => f.slot.toLowerCase() === slot.toLowerCase() && key(f.title) === key(clean(title)),
            )
            .map((f) => f.ep),
        )
        const pending = scope.filter((i) => !present.has(i))
        summary.unavailable = pending.filter((i) => !r.links[i]?.length)
        summary.sources = [
          ...new Set(
            Object.values(r.links)
              .flat()
              .map((a) => a.source),
          ),
        ]
        summary.pending = pending.length
        summary.available = Object.values(r.links).filter((x) => x.length).length
        emit(summary)
        if (cmd === 'resolve') {
          if (summary.unavailable.length) process.exitCode = 2
          continue
        }
        o.count = r.total
        o.id = r.id || o.id
        o.locale = r.locale || o.locale
        if (o.id && present.size && p.records.some((x) => x.id && x.id !== o.id && x.slot === slot))
          throw Error('version mismatch')
        stage = 'transfer'
        const cache = path.join(c.root, '.short-download-cache')
        check(!fs.existsSync(cache) || !fs.lstatSync(cache).isSymbolicLink(), 'cache link')
        let refreshed = false
        async function worker() {
          while (pending.length) {
            const ep = pending.shift()
            let candidates = r.links[ep] || []
            for (let j = 0; j < candidates.length; j++) {
              const src = candidates[j]
              try {
                await download(net, o, ep, src, cache)
                emit({ slot, ep, saved: src.source })
                break
              } catch (e) {
                const reason =
                  /^HTTP \d+$|^(duration mismatch|probe failed|requires clear VOD TS|invalid range|subtitle required|missing audio\/video|invalid subtitle|bad TS|changed source)$/.test(
                    e.message,
                  )
                    ? e.message
                    : 'transfer/validation error'
                emit({ slot, ep, source: src.source, reason })
                if (j + 1 === candidates.length && r.loadFallback && ['yc', 'manifest'].includes(src.source)) {
                  try {
                    await r.loadFallback()
                  } catch {
                    emit({ slot, ep, reason: 'fallback lookup failed' })
                  }
                }
                if (/^HTTP (403|410)$/.test(reason) && src.source.startsWith('watch:') && !refreshed) {
                  refreshed = true
                  try {
                    await appendExternal(net, r, { ...o, watch: src.source.slice(6) })
                  } catch {}
                }
              }
            }
          }
        }
        await Promise.all(Array.from({ length: c.workers }, worker))
      }
      stage = 'verify'
      const report = await verify(o, o.count, inventory(c.root))
      emit(report)
      result.push(report)
      if (!report.rangeOK) process.exitCode = 2
      if (cmd !== 'verify') record(report)
    } catch (e) {
      const row = {
        title,
        slot,
        failed: stage,
        reason: [
          'version mismatch',
          'manifest mismatch',
          'invalid episode range',
          'unconfirmed count',
          'unknown mode',
        ].includes(e.message)
          ? e.message
          : 'check job and source',
      }
      emit(row)
      result.push(row)
      process.exitCode = 2
    }
  }
  if (cmd === 'run') save(path.join(local, 'report-' + Date.now() + '.json'), result)
}
main().catch((e) => {
  console.error(
    e instanceof SyntaxError
      ? 'Invalid JSON'
      : String(e.message)
          .split('\n')[0]
          .replace(/https?:\/\/\S+/gi, '[URL]'),
  )
  process.exitCode = 1
})
