() => {
  if (location.hostname !== 'narto-drama.com') throw Error('Wrong origin')
  const raw = Array.from(
    document.scripts,
    (s) => s.textContent.match(/episodeItemsRaw\s*=\s*(\[.*?\])\s*;/s)?.[1],
  ).find(Boolean)
  if (!raw) throw Error('Episode list not available')
  const list = JSON.parse(raw),
    episodes = []
  const seen = new Set()
  for (const x of list) {
    const ep = Number(x.route_episode_number ?? x.number)
    if (!Number.isInteger(ep) || ep < 1 || ep > list.length || seen.has(ep))
      throw Error('Check numbering')
    seen.add(ep)
    if (!x.is_playable) continue
    const url = [x.direct_play_url, x.play_url, x.schema_content_url].find(
      (s) => typeof s === 'string' && s.startsWith('https://'),
    )
    if (!url) continue
    const u = new URL(url)
    let type
    if (/\.m3u8$/i.test(u.pathname)) type = 'hls'
    else if (/\.mp4$/i.test(u.pathname) || u.hostname === 'video.netshort.com') type = 'mp4'
    else continue
    const subtitle = x.subtitle_url ? new URL(x.subtitle_url, location.origin).href : undefined
    episodes.push({ ep, url, type, subtitle })
  }
  return {
    pageTitle: document.title,
    locale: new URL(location.href).searchParams.get('lang'),
    count: list.length,
    referer: location.origin + '/',
    episodes,
  }
}
