import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { key, check, read } from './core.mjs'

const mysqlPath = process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'MySQL', 'MySQL Server 8.0', 'bin', 'mysql.exe')
const mysql = process.env.YC_MYSQL || (mysqlPath && existsSync(mysqlPath) ? mysqlPath : 'mysql')
const validTable = (name) => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)
export function ycConfigured() {
  const { YC_DATABASE, YC_TITLE_TABLE, YC_EPISODE_TABLE, YC_LOGIN_PATH, YC_HOST, YC_USER, YC_PASSWORD } = process.env
  return Boolean(YC_DATABASE && validTable(YC_TITLE_TABLE) && validTable(YC_EPISODE_TABLE) &&
    (YC_LOGIN_PATH || (YC_HOST && YC_USER && YC_PASSWORD)))
}
export function sql(query) {
  const { YC_HOST, YC_USER, YC_PASSWORD, YC_DATABASE, YC_LOGIN_PATH } = process.env
  check(YC_LOGIN_PATH || (YC_HOST && YC_USER && YC_PASSWORD), 'YC credentials absent')
  check(YC_DATABASE, 'YC database not configured')
  if (YC_LOGIN_PATH) check(/^[\w-]+$/.test(YC_LOGIN_PATH), 'invalid login path')
  const args = YC_LOGIN_PATH
    ? ['--login-path=' + YC_LOGIN_PATH]
    : [
        '--no-defaults',
        '--host=' + YC_HOST,
        '--user=' + YC_USER,
        '--port=' + (process.env.YC_PORT || 3306),
      ]
  args.push(
    '--protocol=tcp',
    '--connect-timeout=12',
    '--default-character-set=utf8mb4',
    '--database=' + YC_DATABASE,
    '--batch',
    '--raw',
    '-N',
  )
  const env = { ...process.env }
  delete env.MYSQL_PWD
  delete env.YC_PASSWORD
  if (!YC_LOGIN_PATH) env.MYSQL_PWD = YC_PASSWORD
  try {
    const out = execFileSync(mysql, args, {
      env,
      input: query + ';\n',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 40000,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 8e6,
    })
    return out
      .trimEnd()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((s) => s.split('\t'))
  } catch {
    throw Error('YC query failed')
  }
}
const literal = (s) => 'CONVERT(0x' + Buffer.from(s).toString('hex') + ' USING utf8mb4)'
export function yc(o, query = sql) {
  const titles = process.env.YC_TITLE_TABLE || (query !== sql && 'titles')
  const episodesTable = process.env.YC_EPISODE_TABLE || (query !== sql && 'episodes')
  check(validTable(titles) && validTable(episodesTable), 'YC tables not configured')
  const variants = [o.title, o.title.replace(/[’‘]/g, "'"), o.title.replace(/'/g, '’')]
  const where = o.id ? "id='" + o.id + "'" : 'title IN (' + variants.map(literal).join(',') + ')'
  const matches = query('SELECT id,title,episode_count,locale_code FROM ' + titles + ' WHERE ' + where)
    .map(([id, title, n, locale]) => ({ id, title, total: +n, locale }))
    .filter(
      (r) =>
        key(r.title) === o.key &&
        (!o.locale || o.locale === r.locale) &&
        (!o.count || o.count === r.total),
    )
  if (matches.length !== 1) return { matches }
  const { id, total, locale } = matches[0]
  check(/^\d+$/.test(id), 'bad id')
  const episodes = query(
    "SELECT serial_no,mp4_url,m3u8_url FROM " + episodesTable + " WHERE playlet_id='" +
      id +
      "' ORDER BY serial_no",
  )
  const links = {}
  for (const [i, mp4, hls] of episodes) {
    check(Number.isInteger(+i) && +i > 0 && +i <= total && !links[i], 'invalid YC sequence')
    links[i] = []
    if (/^https:\/\//i.test(mp4)) links[i].push({ url: mp4, type: 'mp4' })
    if (/^https:\/\//i.test(hls)) links[i].push({ url: hls, type: 'hls' })
  }
  return { id, total, locale, links, matches, source: 'yc' }
}
const decode = (s) =>
  s
    .replace(/&#(?:0*39|x0*27);|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/g, '"')
function pageTitle(b) {
  return decode(b.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '').trim()
}
export function watchPage(b, title) {
  const m = pageTitle(b).match(/^(.+?)\s+[–-]\s+Watch All (\d+) Episodes/i)
  check(m && key(m[1]) === key(title), 'WatchDrama title mismatch')
  const text = b.replaceAll('\\"', '"')
  const urls = Array.from(text.matchAll(/"streamUrl":"([^"]+)"/g), (x) => JSON.parse('"' + x[1] + '"'))
  const ids = Array.from(text.matchAll(/"number":(\d+)/g), (x) => +x[1])
  check(
    urls.length === +m[2] &&
      new Set(urls).size === urls.length &&
      ids.length === urls.length &&
      ids.every((x, i) => x === i + 1),
    'WatchDrama order',
  )
  return urls
}
function series(source, urls, referer) {
  check(urls.length && new Set(urls).size === urls.length, 'duplicate URLs')
  return {
    source,
    total: urls.length,
    links: Object.fromEntries(
      urls.map((url, i) => [
        i + 1,
        [{ url, type: /\.mp4(?:\?|$)/i.test(url) ? 'mp4' : 'hls', headers: { Referer: referer } }],
      ]),
    ),
  }
}
async function dog(net, o, host) {
  const root = 'https://' + host
  const slug = o.title
    .normalize('NFD')
    .replace(/[\u0300-\u036f':’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  const b = (await net.buffer(root + '/drama/' + slug)).data.toString()
  const title = pageTitle(b)
    .split('|')[0]
    .trim()
    .replace(/ (?:Full Episodes Free|Watch Online)$/i, '')
  check(key(title) === o.key, 'title mismatch')
  const api = b.match(/\/api\/eps\/\d+/)?.[0]
  check(api, 'no episode list')
  const rows = JSON.parse((await net.buffer(root + api)).data)
  const options = [],
    watchIDs = new Set()
  for (const { urls } of rows) {
    if (!Array.isArray(urls) || !urls.length) continue
    const id = urls[0].match(/\/flickreels\/(\d+)\/ep1\.m3u8/i)?.[1]
    if (id) watchIDs.add('fk_' + id)
    if (urls.every((url, i) => Number(url.match(/\/(?:ep)?(\d+)\.m3u8(?:\?|$)/i)?.[1]) === i + 1)) {
      options.push(
        series(
          host,
          urls.map((url) => new URL(url, root).href),
          root + '/',
        ),
      )
    }
  }
  return { options, watchIDs }
}
export function manifest(o) {
  const data = read(o.manifest)
  check(
    key(data.title) === o.key &&
      (!o.locale || data.locale === o.locale) &&
      (!o.count || data.count === o.count),
    'manifest mismatch',
  )
  const links = {},
    used = new Set()
  for (const row of data.episodes) {
    check(
      Number.isInteger(row.ep) &&
        row.ep > 0 &&
        row.ep <= data.count &&
        !links[row.ep] &&
        ['mp4', 'hls'].includes(row.type) &&
        typeof row.url === 'string' &&
        !used.has(row.url),
      'manifest episode error',
    )
    links[row.ep] = [
      {
        url: row.url,
        type: row.type,
        subtitle: row.subtitle,
        seconds: row.seconds,
        headers: data.referer ? { Referer: data.referer } : {},
      },
    ]
    used.add(row.url)
  }
  return { source: 'manifest', total: data.count, links, locale: data.locale }
}
export async function resolve(net, c, o, query = sql) {
  const options = [],
    notes = [],
    ids = new Set(),
    mode = o.mode || c.mode || 'auto'
  check(['yc', 'auto', 'external', 'manifest'].includes(mode), 'unknown mode')
  let primary
  if (['yc', 'auto'].includes(mode)) {
    try {
      primary = yc(o, query)
    } catch (e) {
      notes.push(e.message.startsWith('YC ') ? e.message : 'YC data error')
    }
    if (primary?.matches.length > 1) return { choices: primary.matches }
    if (primary?.links) options.push(primary)
    else if (o.id) return { notes: [...notes, 'specified YC id unavailable'] }
  }
  if (mode === 'manifest') check(o.manifest, 'manifest required')
  if (o.manifest && mode !== 'yc') options.push(manifest(o))
  const need =
    !options.length ||
    !options[0].total ||
    Object.values(options[0].links).filter((a) => a.length).length < options[0].total
  if (['auto', 'external'].includes(mode) && (need || o.fallback)) {
    if (o.watch) ids.add(o.watch)
    if (!o.watch)
      for (const host of ['dramadog.app', 'dramakoala.com']) {
        try {
          const { options: extra, watchIDs } = await dog(net, o, host)
          options.push(...extra)
          for (const id of watchIDs) ids.add(id)
        } catch {
          notes.push(host + ' unavailable')
        }
      }
    for (const id of ids) {
      check(/^[a-z]{2}_\d+$/.test(id), 'invalid WatchDrama ID')
      try {
        const b = (await net.buffer('https://watchdrama.app/watch/' + id)).data.toString()
        options.push(series('watch:' + id, watchPage(b, o.title), 'https://watchdrama.app/'))
      } catch {
        notes.push('watch unavailable')
      }
    }
  }
  const counts = [...new Set(options.map((a) => a.total))]
  const total = primary?.total || o.count || (counts.length === 1 ? counts[0] : undefined)
  if (!total || !options.length) return { counts, notes: notes.length ? notes : ['no matching source'] }
  const links = {}
  for (const entry of options) {
    if (entry.total !== total) {
      notes.push(entry.source + ' count ' + entry.total + ' excluded')
      continue
    }
    for (const [n, list] of Object.entries(entry.links)) {
      const dest = (links[n] ||= [])
      for (const src of list)
        if (!dest.some((d) => d.url === src.url)) dest.push({ ...src, source: entry.source })
    }
  }
  const result = { total, links, notes, id: primary?.id, locale: primary?.locale || options[0]?.locale }
  if (mode === 'auto' && primary?.links && !need && !o.fallback) {
    // Concurrent episode failures share one lookup, deferred until YC links are exhausted.
    let lookup
    result.loadFallback = () => (lookup ??= appendExternal(net, result, o))
  }
  return result
}

export async function appendExternal(net, result, o) {
  const extra = await resolve(net, {}, {
    ...o,
    mode: 'external',
    count: result.total,
    manifest: null,
  })
  if (extra.total !== result.total) return
  for (const [n, list] of Object.entries(extra.links)) {
    const current = (result.links[n] ||= [])
    for (const item of list)
      if (!current.some((x) => x.url === item.url)) current.push(item)
  }
}
