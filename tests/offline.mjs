import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config, key, inventory, plan, verify, save, wanted, name } from '../scripts/core.mjs'
import { yc, resolve, watchPage } from '../scripts/sources.mjs'
import { Meter, Transport, download, playlist } from '../scripts/media.mjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'short-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function response(data, code = 200, headers = {}) {
  return Object.assign(Readable.from([data]), {
    statusCode: code,
    headers: { 'content-length': String(data.length), ...headers },
  })
}
test('history, incomplete titles, slots and variants', (t) => {
  const root = fixture(t)
  const c = config({
    root,
    prefix: 'h',
    start: 2,
    items: ["Sample's Cut", 'Sample’s Cut', "Sample's Cut 2", "Sample's Cut (Dubbed)", 'A:B', 'A'],
  })
  const h = [
    { title: 'Sample’s Cut', complete: true },
    { title: 'A:B', complete: false },
  ]
  fs.mkdirSync(path.join(root, 'A'))
  fs.writeFileSync(path.join(root, 'A', 'old.txt'), 'keep')
  const p = plan(c, h, [])
  assert.deepEqual(
    p.map((x) => x.action),
    ['confirm-history', 'batch-repeat', 'resolve', 'resolve', 'resolve', 'occupied'],
  )
  assert.equal(p[4].slot, 'A - B')
  assert.equal(name('A:B', 4), 'A - B - E04.mp4')
  assert.deepEqual(wanted({ tail: 3 }, 5), [3, 4, 5])
  assert.throws(() => config({ items: [{ title: 'A', slot: '../v1' }] }))
  assert.throws(() => config({ items: [{ title: 'A', id: 9007199254740993 }] }))
})
test('automatic folders follow titles and explicit legacy folders remain usable', (t) => {
  const root = fixture(t)
  const title = '回家, My Love (Dubbed)'
  const c = config({
    root,
    items: [title, title, 'First: Love?', 'NUL', '.short-download-cache', { title: '旧剧', slot: 'v1' }],
  })
  assert.deepEqual(c.items.map((o) => o.slot), [
    title, title, 'First - Love -', '_NUL', '_.short-download-cache', 'v1',
  ])
  assert.equal(c.items[0].dir, path.join(root, title))
  assert.equal(plan(c, [], [])[1].action, 'batch-repeat')
  assert.throws(() => config({ items: ['A/B', 'A?B'] }), /directory conflict/)
  for (const slot of ['..', '.', 'a/b', 'a\\b', 'C:', 'NUL.txt', '.short-download-cache']) {
    assert.throws(() => config({ items: [{ title, slot }] }), /invalid slot/)
  }
  fs.mkdirSync(path.join(root, 'v1'))
  fs.writeFileSync(path.join(root, 'v1', name('旧剧', 1)), 'keep')
  const files = inventory(root)
  const next = config({ root, items: ['旧剧'] })
  assert.equal(plan(next, [], files)[0].action, 'confirm-history')
  assert.equal(plan(next, [], files, new Set(['旧剧']))[0].action, 'other-slot')
  assert.equal(plan(c, [], files, new Set(['v1'])).at(-1).action, 'resolve')
})
test('prior downloads require confirmation even without files or with old job flags', (t) => {
  const root = fixture(t)
  const c = config({
    root,
    skip: false,
    items: [
      { title: 'Full', redownload: true },
      { title: 'Partial', first: 51, last: 52 },
      'Range',
      'Failed',
      { title: 'Version', locale: 'en-US', id: '2' },
      'Local',
    ],
  })
  const history = [
    { title: 'Full', complete: true },
    { title: 'Partial', valid: 50, total: 52, complete: false, rangeOK: false },
    { title: 'Range', first: 1, last: 5, total: 20, rangeOK: true },
    { title: 'Failed', valid: 0, complete: false, rangeOK: false },
    { title: 'Version', locale: 'es-ES', id: '1', complete: true },
  ]
  fs.mkdirSync(c.items[5].dir)
  fs.writeFileSync(path.join(c.items[5].dir, name('Local', 1)), 'keep')
  const files = inventory(root)
  const actions = (slots) => plan(c, history, files, slots).map((x) => x.action)
  const ask = 'confirm-history'
  assert.deepEqual(actions(), [ask, ask, ask, 'resolve', 'resolve', ask])
  assert.deepEqual(actions(new Set(['Partial', 'Local'])), [ask, 'resolve', ask, 'resolve', 'resolve', 'resolve'])
  fs.mkdirSync(c.items[0].dir)
  fs.writeFileSync(path.join(c.items[0].dir, 'other.txt'), 'keep')
  assert.equal(actions(new Set(['Full']))[0], 'occupied')
})

test('CLI gates history before source access and scopes consent to one run', (t) => {
  const root = fixture(t)
  fs.cpSync(new URL('../scripts/', import.meta.url), path.join(root, 'scripts'), { recursive: true })
  const job = path.join(root, 'job.json')
  save(job, {
    root: path.join(root, 'videos'),
    mode: 'manifest',
    items: ['Old, Part 1', 'Requested', 'Partial'],
  })
  save(path.join(root, '.local', 'history.json'), [
    { title: 'Old, Part 1', complete: true },
    { title: 'Partial', valid: 1 },
  ])
  save(path.join(root, '.local', 'requests.json'), ['Requested'])
  const run = (cmd, ...args) => {
    const p = spawnSync(process.execPath, ['scripts/short.mjs', cmd, job, ...args], {
      cwd: root, windowsHide: true, encoding: 'utf8',
    })
    assert.equal(p.status, cmd === 'plan' ? 0 : 2, p.stderr)
    return p.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line))
  }
  const plans = run('plan')
  assert.equal(plans[0].existing, 0)
  assert.equal(plans[1].previousRequest, true)
  assert.equal(plans[1].action, 'resolve')
  // Missing manifests make source access observable without making any network requests.
  const stages = (rows) => rows.map((r) => r.action || r.failed)
  const blocked = ['confirm-history', 'resolve', 'confirm-history']
  assert.deepEqual(stages(run('resolve')), blocked)
  assert.deepEqual(stages(run('run', '--confirm-history', 'Old, Part 1')), ['resolve', 'resolve', 'confirm-history'])
  assert.deepEqual(stages(run('resolve', '--confirm-history', 'Old, Part 1', '--confirm-history', 'Partial')),
    ['resolve', 'resolve', 'resolve'])
  assert.deepEqual(stages(run('run')), blocked)
})

test('YC ambiguous records do not resolve, NULL does not shift', () => {
  const title = "Sample's Title"
  const o = { title, key: key(title) }
  const a = ['9007199254740993', title, '3', 'en-US']
  assert.equal(yc(o, () => [a, ['2', title, '8', 'en-US']]).matches.length, 2)
  const x = yc(o, (q) => {
    assert.ok(q.startsWith('SELECT ') && !q.includes(title))
    return q.includes('serial_no')
      ? [
          [1, 'https://cdn.example/a', 'NULL'],
          [2, 'NULL', 'NULL'],
          [3, 'https://cdn.example/c', 'NULL'],
        ]
      : [a]
  })
  assert.equal(x.id, a[0])
  assert.deepEqual(x.links[2], [])
  assert.equal(x.links[3][0].type, 'mp4')
})
const watchFixture =
  '<title>Title – Watch All 2 Episodes Free</title>{"number":1,"streamUrl":"https://test.example/1"}{"number":2,"streamUrl":"https://test.example/2"}'
test('default prefers YC, fills gaps and shares a single on-demand lookup after failure', async () => {
  const o = config({ items: [{ title: 'Title', watch: 'fk_20' }] }).items[0]
  const rows = [[1, 'https://yc.example/1', 'NULL']]
  const query = (q) => (q.includes('serial_no') ? rows : [['1', o.title, '2', 'en-US']])
  const requests = []
  const net = {
    async buffer(url) {
      requests.push(url)
      return { data: Buffer.from(watchFixture) }
    },
  }
  const only = await resolve(net, { mode: 'yc' }, o, query)
  assert.equal(only.links[2], undefined)
  assert.equal(only.loadFallback, undefined)
  assert.equal(requests.length, 0)

  const partial = await resolve(net, {}, o, query)
  assert.deepEqual(partial.links[1].map((s) => s.source), ['yc', 'watch:fk_20'])
  assert.equal(partial.links[2][0].source, 'watch:fk_20')
  assert.equal(partial.loadFallback, undefined)
  assert.equal(requests.length, 1)

  rows.push([2, 'https://yc.example/2', 'NULL'])
  const full = await resolve(net, {}, o, query)
  const candidates = full.links[1]
  assert.deepEqual(candidates.map((s) => s.source), ['yc'])
  assert.equal(requests.length, 1)
  await Promise.all([full.loadFallback(), full.loadFallback()])
  assert.equal(requests.length, 2)
  assert.deepEqual(candidates.map((s) => s.source), ['yc', 'watch:fk_20'])
  assert.equal(full.links[2][1].source, 'watch:fk_20')

  const strict = await resolve(net, { mode: 'auto' }, { ...o, mode: 'yc' }, query)
  assert.equal(strict.loadFallback, undefined)
  assert.equal(requests.length, 2)
  const absent = await resolve(net, {}, o, () => [])
  assert.equal(absent.links[1][0].source, 'watch:fk_20')
  const direct = await resolve(net, {}, { ...o, mode: 'external' }, query)
  assert.equal(direct.links[1][0].source, 'watch:fk_20')
})
test('source conflicts and HLS gates', async () => {
  const b = watchFixture
  assert.equal(watchPage(b, 'Title').length, 2)
  assert.throws(() => watchPage(b.replace('"number":1', '"number":2'), 'Title'))
  assert.throws(() => watchPage(b, 'Another'))
  const net = {
    buffer: async (u) => ({
      data: Buffer.from(
        u.includes('watchdrama')
          ? b
          : u.includes('/api/')
            ? '[{"urls":["https://example.org/flickreels/20/ep1.m3u8"]}]'
            : '<title>Title Full Episodes Free | DramaDog</title>/api/eps/123',
      ),
    }),
  }
  const o = config({ items: ['Title'] }).items[0]
  const r = await resolve(net, { mode: 'external' }, o)
  assert.deepEqual(r.counts, [1, 2])
  const p = '#EXTM3U\n#EXTINF:3,\na.ts\n#EXT-X-ENDLIST'
  assert.throws(() => playlist(p + '\n#EXT-X-KEY:METHOD=AES-128', 'https://example.org/x'))
  assert.throws(() => playlist(p.replace('#EXT-X-ENDLIST', ''), 'https://example.org/x'))
})
test('default is unlimited, tracks bytes without pacing and restores unlimited after two reductions', async () => {
  const c = config({ items: ['Example'] })
  assert.equal(c.rate, Infinity)
  assert.equal(config({ items: ['Example'], mbps: 7 }).rate, 7)
  const m = new Meter(c.rate, 0)
  await m.charge(2000)
  assert.equal(m.bytes, 2000)
  assert.equal(m.next, 0)
  const batch = new Meter(c.rate, 0)
  batch.record(20e6, 500)
  batch.retry(800)
  batch.retry(900)
  assert.equal(batch.cap, Infinity)
  batch.retry(1000)
  assert.equal(batch.cap, 16e6)
  for (const time of [1100, 1200, 1300]) batch.retry(time)
  assert.equal(batch.cap, 12.8e6)
  batch.tick(301300)
  assert.equal(batch.cap, 16e6)
  batch.tick(601300)
  assert.equal(batch.cap, Infinity)
  assert.deepEqual(batch.stack, [])
})

test('third disconnect uses recent throughput, then 80% of previous cap, restore every five minutes', () => {
  const m = new Meter(10, 0)
  const other = new Meter(6, 0)
  m.record(120e6, 5000)
  m.tick(15000)
  // The last logged rate was 8 MB/s, but the latest 15 s average is 5 MB/s.
  m.record(75e6, 24000)
  m.retry(28000)
  m.retry(29000)
  assert.equal(m.cap, 10e6)
  m.retry(30000)
  assert.equal(m.cap, 4e6)
  assert.equal(m.retries, 0)
  for (const time of [30100, 30200, 30300]) m.retry(time)
  assert.equal(m.cap, 3.2e6)
  assert.deepEqual(m.stack, [10e6, 4e6])
  assert.equal(other.cap, 6e6)
  assert.equal(other.retries, 0)
  m.retry(50000)
  m.tick(349999)
  assert.equal(m.cap, 3.2e6)
  m.tick(350000)
  assert.equal(m.cap, 4e6)
  assert.equal(m.retries, 0)
  m.tick(649999)
  assert.equal(m.cap, 4e6)
  m.tick(650000)
  assert.equal(m.cap, 10e6)
  assert.deepEqual(m.stack, [])
})

test('1 MB/s floor, low original cap and low actual speed remain stable', () => {
  for (const [cap, speed, expected] of [[10, 1.2, 1], [10, 1, 10], [10, 0.9, 10], [0.8, 0.8, 0.8]]) {
    const m = new Meter(cap, 0)
    m.record(speed * 1e6, 500)
    for (const t of [800, 900, 1000]) m.retry(t)
    assert.equal(m.cap, expected * 1e6)
    m.tick(301000)
    assert.equal(m.cap, cap * 1e6)
  }
})

test('slow transfers do not trigger an extra cut, retries at recovery start a new interval', () => {
  const m = new Meter(6, 0)
  m.record(5e6, 500)
  for (const t of [800, 900, 1000]) m.retry(t)
  assert.equal(m.cap, 4e6)
  m.record(9e6, 18000)
  for (const t of [19000, 19500, 20000]) m.retry(t)
  assert.equal(m.cap, 4e6)
  m.retry(320000)
  assert.equal(m.cap, 6e6)
  assert.equal(m.retries, 1)
})

test('HTTP retries do not count as disconnects', async () => {
  const meter = new Meter(6)
  const net = new Transport(meter)
  let calls = 0
  await net.attempt(async () => {
    if (!calls++) throw Error('HTTP 503')
  })
  assert.equal(calls, 2)
  assert.equal(meter.retries, 0)
  assert.equal(meter.stack.length, 0)
})

test('MP4 checkpoint, If-Range and HLS TS with subtitle, no external requests', async (t) => {
  const root = fixture(t),
    cache = path.join(root, 'cache')
  const o = config({ root, items: ['Fixture'] }).items[0]
  const clip = path.join(root, 'example.mp4')
  const ts = path.join(root, 'example.ts')
  const ff = (args) =>
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true })
  ff([
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=160x90:r=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=330',
    '-t',
    '2',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    clip,
  ])
  ff(['-i', clip, '-c', 'copy', '-f', 'mpegts', ts])
  const data = fs.readFileSync(clip),
    url = 'https://example.org/clip.mp4'
  let calls = 0
  const net = new Transport(new Meter(5), async (u, h) => {
    calls++
    if (u === url) {
      const pos = Number(h.Range.match(/\d+/)[0])
      if (calls === 2) throw Error('simulate stop')
      if (pos) assert.equal(h['If-Range'], '"v1"')
      const end = pos ? data.length : 100
      return response(data.subarray(pos, end), 206, {
        'content-range': 'bytes ' + pos + '-' + (end - 1) + '/' + data.length,
        etag: '"v1"',
      })
    }
    if (u.endsWith('.vtt'))
      return response(Buffer.from('WEBVTT\n\n00:00:00.100 --> 00:00:01.000\nSample\n'))
    if (String(u).endsWith('.ts')) return response(fs.readFileSync(ts))
    return Object.assign(response(Buffer.from('#EXTM3U\n#EXTINF:2,\nclip.ts\n#EXT-X-ENDLIST')), {
      finalURL: u,
    })
  })
  await assert.rejects(download(net, o, 1, { url }, cache), /simulate stop/)
  assert.equal(inventory(root).length, 0)
  await download(net, o, 1, { url }, cache)
  assert.deepEqual(fs.readFileSync(path.join(root, 'Fixture', 'Fixture - E01.mp4')), data)
  await download(
    net,
    { ...o, sub: 'spa' },
    2,
    { type: 'hls', url: 'https://example.org/index.m3u8', subtitle: 'https://example.org/sub.vtt' },
    cache,
  )
  fs.copyFileSync(clip, path.join(o.dir, name(o.title, 3)))
  const result = await verify(o, 4, inventory(root))
  assert.deepEqual(result.duplicates, [[1, 3]])
  assert.deepEqual(result.missing, [4])
  assert.equal(result.valid, 2)
  const file = path.join(root, 'source.json')
  save(file, { title: o.title, count: 2, episodes: [{ ep: 2, type: 'mp4', url }] })
  const r = await resolve(net, { mode: 'manifest' }, { ...o, manifest: file })
  assert.equal(r.links[2][0].url, url)
})

test('Narto adapter retains unavailable gaps and resolves subtitles', async () => {
  const { runInNewContext } = await import('node:vm')
  const code = fs.readFileSync(new URL('../scripts/narto-page.js', import.meta.url), 'utf8')
  const list = [
    { number: 1, is_playable: false },
    { number: 2, is_playable: true, play_url: 'https://cdn.example/2.m3u8', subtitle_url: '/es/2.vtt' },
  ]
  const adapter = runInNewContext('(' + code + ')', {
    URL,
    location: new URL('https://narto-drama.com/detail/watch/sample/1?lang=es-ES'),
    document: {
      title: 'Sample',
      scripts: [{ textContent: 'episodeItemsRaw = ' + JSON.stringify(list) + ';' }],
    },
  })
  const result = adapter()
  assert.equal(result.count, 2)
  assert.equal(result.episodes[0].ep, 2)
  assert.equal(result.episodes[0].subtitle, 'https://narto-drama.com/es/2.vtt')
})
