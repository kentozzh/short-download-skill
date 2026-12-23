import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import dns from 'node:dns'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, sha, probe, name, read, save } from './core.mjs'

export class Meter {
  constructor(rate = Infinity, now = performance.now()) {
    this.cap = rate * 1e6
    this.stack = []
    this.retries = 0
    this.last = this.start = this.logged = now
    this.samples = []
    this.bytes = 0
    this.next = 0
  }
  // Count completed transfers from every worker in this task, in 100 ms buckets.
  record(n, now = performance.now()) {
    const recent = this.samples.at(-1)
    if (recent && now - recent.time < 100) recent.bytes += n
    else this.samples.push({ time: now, bytes: n })
    this.bytes += n
  }
  speed(now) {
    const from = Math.max(this.start, now - 15000)
    while (this.samples.length && this.samples[0].time < from) {
      this.bytes -= this.samples.shift().bytes
    }
    return (1000 * this.bytes) / Math.max(now - from, 1)
  }
  tick(now = performance.now()) {
    if (now - this.logged >= 15000) {
      console.error('bytes/s', Math.round(this.speed(now)), 'cap', this.cap, 'disconnects', this.retries)
      this.logged = now
    }
    if (this.stack.length && now - this.last >= 300000) {
      const old = this.cap
      this.cap = this.stack.pop()
      this.last = now
      this.retries = 0
      console.error('restore', old, this.cap)
    }
  }
  retry(now = performance.now()) {
    // A retry can arrive after the recovery deadline but before the next timer tick.
    this.tick(now)
    this.last = now
    if (++this.retries < 3) return
    this.retries = 0
    const actual = this.speed(now)
    if (actual <= 1e6 || this.cap <= 1e6) return
    const base = this.stack.length ? this.cap : Math.min(this.cap, actual)
    this.stack.push(this.cap)
    this.cap = Math.max(1e6, Math.floor(base * 0.8))
    console.error('downshift', this.stack.at(-1), this.cap, 'measured', Math.round(actual))
  }
  async charge(n) {
    if (this.cap === Infinity) return this.record(n)
    const now = performance.now()
    this.next = Math.max(this.next, now) + (1000 * n) / this.cap
    await sleep(this.next - now)
    this.record(n)
  }
}

const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 12,
  family: 4,
  lookup(host, options, cb) {
    dns.lookup(host, { family: 4 }, (err, ip) => {
      if (err) return cb(err)
      if (/^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(ip))
        return cb(Error('private host'))
      if (options.all) cb(null, [{ address: ip, family: 4 }])
      else cb(null, ip, 4)
    })
  },
})
function request(url, headers = {}, left = 4) {
  const u = new URL(url)
  check(
    u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname),
    'invalid public HTTPS URL',
  )
  return new Promise((resolve, reject) => {
    const q = https.get(
      u,
      {
        agent,
        headers: { 'User-Agent': 'Mozilla/5.0', ...headers },
        signal: AbortSignal.timeout(600000),
      },
      (r) => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && left && r.headers.location) {
          r.destroy()
          try {
            resolve(request(new URL(r.headers.location, u), headers, left - 1))
          } catch (e) {
            reject(e)
          }
        } else {
          r.finalURL = u.href
          resolve(r)
        }
      },
    )
    q.on('error', reject)
    q.setTimeout(40000, () => q.destroy(Object.assign(Error('stall'), { code: 'ETIMEDOUT' })))
  })
}
function status(r) {
  if (r.statusCode !== 200) {
    r.destroy()
    throw Error('HTTP ' + r.statusCode)
  }
}
export class Transport {
  constructor(meter, open = request) {
    this.meter = meter
    this.open = open
  }
  async attempt(fn) {
    for (let retry = 0; ; retry++) {
      try {
        return await fn()
      } catch (e) {
        const lost =
          [
            'ECONNRESET',
            'ETIMEDOUT',
            'EPIPE',
            'ECONNABORTED',
            'ERR_STREAM_PREMATURE_CLOSE',
            'ABORT_ERR',
            'ENETUNREACH',
          ].includes(e.code) || e.message === 'short body'
        if (retry >= 4 || (!lost && !/^HTTP (429|5\d\d)$/.test(e.message))) throw e
        if (lost) this.meter.retry()
        console.error('retry', retry + 1, lost ? 'disconnect' : 'HTTP')
        await sleep(800 * 2 ** retry)
      }
    }
  }
  async buffer(url, headers = {}, max = 8e6) {
    return this.attempt(async () => {
      const r = await this.open(url, headers)
      status(r)
      const blocks = []
      let size = 0
      for await (const b of r) {
        size += b.length
        check(size <= max, 'oversize response')
        await this.meter.charge(b.length)
        blocks.push(b)
      }
      check(
        size > 0 && (!r.headers['content-length'] || size === +r.headers['content-length']),
        'short body',
      )
      return { data: Buffer.concat(blocks), url: r.finalURL }
    })
  }
  async mp4(src, tmp) {
    const meta = tmp + '.json'
    const size = () => (fs.existsSync(tmp) ? fs.statSync(tmp).size : 0)
    const identity = sha(src.url.split('?')[0])
    let known = fs.existsSync(meta) ? read(meta) : {}
    if (known.identity !== identity || !known.etag || /^W\//.test(known.etag)) known = {}
    while (true) {
      const finished = await this.attempt(async () => {
        let at = known.etag ? size() : 0
        if (at && at === known.total) return true
        const headers = { ...src.headers, Range: 'bytes=' + at + '-' }
        if (at) headers['If-Range'] = known.etag
        const r = await this.open(src.url, headers)
        try {
          const m = r.headers['content-range']?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
          const etag = r.headers.etag
          let total, end
          if (r.statusCode === 206) {
            check(m && +m[1] === at && +m[2] >= at && +m[2] < +m[3], 'invalid range')
            total = +m[3]
            end = +m[2] + 1
            check(!at || (known.total === total && known.etag === etag), 'changed source')
          } else {
            status(r)
            at = 0
            total = end = +r.headers['content-length']
          }
          check(Number.isSafeInteger(total) && total > 0, 'unknown length')
          if (!at) fs.writeFileSync(tmp, '')
          known = { identity, total, etag }
          save(meta, known)
          const fd = fs.openSync(tmp, 'a')
          try {
            for await (const block of r) {
              check(at + block.length <= end, 'overflow')
              await this.meter.charge(block.length)
              fs.writeFileSync(fd, block)
              at += block.length
            }
          } finally {
            fs.closeSync(fd)
          }
          check(at === end, 'short body')
          if (at < total && (!etag || /^W\//.test(etag))) throw Error('range without validator')
          return at === total
        } finally {
          r.destroy()
        }
      })
      if (finished) return
    }
  }
}

export function playlist(data, base) {
  const text = data.toString().trim()
  check(
    text.startsWith('#EXTM3U') &&
      text.includes('#EXT-X-ENDLIST') &&
      !/#EXT-X-(KEY|SESSION-KEY|MAP|BYTERANGE|STREAM-INF|GAP)/.test(text),
    'requires clear VOD TS',
  )
  const links = text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith('#'))
    .map((x) => new URL(x, base).href)
  const durations = [...text.matchAll(/#EXTINF:([\d.]+)/g)].map((x) => Number(x[1]))
  check(
    links.length && links.length === durations.length && durations.every((x) => x > 0),
    'bad playlist',
  )
  return { links, duration: durations.reduce((a, b) => a + b, 0) }
}
function mux(tmp, sub, lang, out) {
  const args = ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-i', tmp]
  if (lang) args.push('-protocol_whitelist', 'file', '-i', sub)
  args.push('-map', '0:v:0', '-map', '0:a:0', '-c', 'copy')
  if (lang)
    args.push(
      '-map',
      '1:s:0',
      '-c:s',
      'mov_text',
      '-metadata:s:s:0',
      'language=' + lang,
      '-disposition:s:0',
      'default',
    )
  execFileSync('ffmpeg', [...args, '-movflags', '+faststart', out], {
    timeout: 180000,
    windowsHide: true,
    stdio: 'ignore',
  })
}
export async function download(net, o, i, src, cache) {
  const file = path.join(o.dir, name(o.title, i))
  check(!fs.existsSync(file), 'existing file')
  const dir = path.join(cache, sha(JSON.stringify([o.dir, o.identity, i, src.url.split('?')[0]])))
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, 'raw.part'),
    out = path.join(dir, 'ready.mp4'),
    sub = path.join(dir, 'sub.vtt')
  let expected = o.durations?.[i] || src.seconds
  if (o.sub) check(src.subtitle, 'subtitle required')
  if (src.type === 'hls') {
    const result = await net.buffer(src.url, src.headers)
    const { links, duration } = playlist(result.data, result.url)
    expected ||= duration
    const fd = fs.openSync(tmp, 'w')
    try {
      for (const [index, url] of links.entries()) {
        const part = path.join(dir, index + '-' + sha(url.split('?')[0]) + '.ts')
        if (!fs.existsSync(part)) {
          const { data } = await net.buffer(url, src.headers, 64e6)
          check(data.length >= 188 && data[0] === 71, 'bad TS')
          fs.writeFileSync(part + '.part', data)
          fs.renameSync(part + '.part', part)
        }
        fs.writeFileSync(fd, fs.readFileSync(part))
      }
    } finally {
      fs.closeSync(fd)
    }
  } else await net.mp4(src, tmp)
  if (o.sub) {
    check(/^[a-z]{3}$/.test(o.sub) && src.subtitle, 'subtitle required')
    const { data } = await net.buffer(src.subtitle, src.headers)
    check(data.toString().includes('-->'), 'invalid subtitle')
    fs.writeFileSync(sub, data)
  }
  const remux = src.type === 'hls' || o.sub
  if (remux) mux(tmp, sub, o.sub, out)
  const ready = remux ? out : tmp
  let actual
  try {
    actual = probe(ready, o.sub)
  } catch {
    if (!remux) fs.rmSync(tmp + '.json', { force: true })
    throw Error('probe failed')
  }
  check(!expected || Math.abs(actual - expected) <= 2, 'duration mismatch')
  fs.mkdirSync(o.dir, { recursive: true })
  fs.linkSync(ready, file)
  fs.rmSync(dir, { recursive: true, force: true })
}
