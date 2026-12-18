import { config } from './config.js'
import { pyResolveStream } from './pybridge.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

function extractFromPacked(html) {
  const m = html.match(/'m3u8(.*?)video/)
  if (!m) return null
  const parts = m[1].split('|').reverse()
  if (parts.length < 9) return null
  const scheme = parts[1]
  const host = `${parts[2]}.${parts[3]}`
  const uuid = `${parts[4]}-${parts[5]}-${parts[6]}-${parts[7]}-${parts[8]}`
  if (!scheme || !host || !uuid.includes('-')) return null
  return {
    uuid,
    masterUrl: `${scheme}://${host}/${uuid}/playlist.m3u8`,
    method: 'packed-m3u8',
  }
}

function extractNearSeek(html) {
  // Prefer UUID immediately before /seek/ (handles JSON-escaped surrit paths).
  const direct = html.match(
    /surrit\.com(?:\\+\/|\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\\+\/|\/)seek/i,
  )
  if (direct) {
    const uuid = direct[1]
    return {
      uuid,
      masterUrl: `https://surrit.mrstcdn.store/${uuid}/playlist.m3u8`,
      method: 'seek-uuid',
    }
  }
  const idx = html.indexOf('seek')
  if (idx < 40) return null
  const slice = html.slice(Math.max(0, idx - 80), idx)
  const m = slice.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  )
  if (!m) return null
  const uuid = m[1]
  return {
    uuid,
    masterUrl: `https://surrit.mrstcdn.store/${uuid}/playlist.m3u8`,
    method: 'seek-uuid',
  }
}

function extractLooseSurrit(html) {
  const m = html.match(
    /https?:\/\/(?:[\w-]+\.)?surrit\.com\/([0-9a-f-]{36})\/playlist\.m3u8/i,
  )
  if (m) {
    return {
      uuid: m[1],
      masterUrl: m[0].replace('http://', 'https://'),
      method: 'loose-url',
    }
  }
  const esc = html.match(
    /surrit\.com(?:\\+\/|\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  )
  if (!esc) return null
  const uuid = esc[1]
  return {
    uuid,
    masterUrl: `https://surrit.mrstcdn.store/${uuid}/playlist.m3u8`,
    method: 'surrit-uuid',
  }
}

export function parseStreamFromHtml(html) {
  return extractFromPacked(html) || extractNearSeek(html) || extractLooseSurrit(html)
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
  })
  const text = await res.text()
  return { ok: res.ok, status: res.status, url: res.url, text }
}

function normalizeDm(dm) {
  const n = Number(dm)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null
}

/** Build detail URL candidates; known Recombee dm shard first. */
function naiveCandidateUrls(id, dm) {
  const urls = []
  const langs = ['', config.detailLang, 'cn', 'en', 'zh', 'ja'].filter(
    (v, i, arr) => v !== undefined && arr.indexOf(v) === i,
  )
  const dmN = normalizeDm(dm)
  for (const base of config.detailBases) {
    const root = base.replace(/\/$/, '')
    if (dmN) {
      for (const lang of langs) {
        urls.push(
          lang
            ? `${root}/dm${dmN}/${lang}/${id}`
            : `${root}/dm${dmN}/${id}`,
        )
      }
    }
    for (const lang of langs) {
      urls.push(lang ? `${root}/${lang}/${id}` : `${root}/${id}`)
    }
  }
  return [...new Set(urls)]
}

/** Naive fetch fallback (often 403 without curl_cffi) */
async function resolveStreamNaive(id, dm = null) {
  const errors = []
  for (const url of naiveCandidateUrls(id, dm)) {
    try {
      const { ok, status, text, url: finalUrl } = await fetchText(url)
      if (!ok) {
        errors.push(`${url} -> ${status}`)
        continue
      }
      const parsed = parseStreamFromHtml(text)
      if (parsed) {
        return { ...parsed, sourceUrl: finalUrl }
      }
      errors.push(`${url} -> parse miss (${text.length}b)`)
    } catch (e) {
      errors.push(`${url} -> ${e.message}`)
    }
  }
  const err = new Error(`stream resolve failed for ${id}`)
  err.code = 'PARSE'
  err.details = errors.slice(0, 8).join('; ')
  throw err
}

/**
 * Preferred: Python curl_cffi impersonation.
 * @param {string} id
 * @param {{ dm?: number|string|null }} [opts]
 */

/** Verify a master playlist actually serves (MissAV CDN origin can 503 new titles). */
async function playlistOk(url, referer) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 25000)
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: referer || 'https://missav.fans/' },
      signal: ctrl.signal,
    })
    clearTimeout(timer)
    if (!res.ok) return false
    const text = await res.text()
    return text.trimStart().startsWith('#EXTM3U')
  } catch {
    return false
  }
}

function mediaCodeOf(id) {
  return String(id || '')
    .toLowerCase()
    .replace(/-uncensored-leak$/i, '')
    .replace(/-chinese-subtitle$/i, '')
    .replace(/-english-subtitle$/i, '')
}

/** 123av / njav (same backend): detail page → embed → /stream JSON → m3u8. */
async function resolveVia123av(id, host = '123av.com') {
  const code = mediaCodeOf(id)
  const page = await fetchText(`https://${host}/en/v/${code}`)
  if (!page.ok) throw new Error(`${host} detail ${page.status}`)
  const m = page.text.match(/player\(JSON\.parse\('(\[.*?\])'\)/)
  if (!m) throw new Error(`${host} episodes not found`)
  const episodes = JSON.parse(JSON.parse(`"${m[1]}"`))
  const embedUrl = episodes?.[0]?.url
  if (!embedUrl) throw new Error(`${host} embed missing`)
  const embed = new URL(embedUrl)
  const hashId = embed.pathname.split('/').filter(Boolean).pop()
  const streamRes = await fetch(`${embed.origin}/stream?id=${encodeURIComponent(hashId)}`, {
    headers: { 'User-Agent': UA, Referer: embedUrl },
  })
  if (!streamRes.ok) throw new Error(`${host} stream ${streamRes.status}`)
  const data = await streamRes.json()
  const masterUrl = data?.media?.stream
  if (!masterUrl) throw new Error(`${host} stream url missing`)
  return { uuid: null, masterUrl, method: host, sourceUrl: page.url, referer: embed.origin + '/' }
}

/** Jable: detail page embeds the m3u8 directly (often CF-challenged from VPS). */
async function resolveViaJable(id) {
  const code = mediaCodeOf(id)
  const page = await fetchText(`https://jable.tv/videos/${code}/`)
  if (!page.ok) throw new Error(`jable detail ${page.status}`)
  const m = page.text.match(/https?:\/\/[^\s"'\\]+\.m3u8[^\s"'\\]*/)
  if (!m) throw new Error('jable m3u8 not found')
  return { uuid: null, masterUrl: m[0], method: 'jable', sourceUrl: page.url }
}

const FALLBACK_SOURCES = [
  ['123av', (id) => resolveVia123av(id, '123av.com')],
  ['njav', (id) => resolveVia123av(id, 'njav.tv')],
  ['jable', resolveViaJable],
]

/** Try fallback providers; return the first whose playlist verifies. */
async function resolveViaFallbacks(id) {
  const errors = []
  for (const [name, fn] of FALLBACK_SOURCES) {
    try {
      const stream = await fn(id)
      if (await playlistOk(stream.masterUrl, stream.referer || stream.sourceUrl)) return stream
      errors.push(`${name}: playlist unavailable`)
    } catch (e) {
      errors.push(`${name}: ${e.message}`)
    }
  }
  const err = new Error('all fallback sources failed')
  err.details = errors.join('; ')
  throw err
}

export async function resolveStream(id, opts = {}) {
  const dm = normalizeDm(opts?.dm)
  let primary = null
  let primaryErr = null
  try {
    const data = await pyResolveStream(id, { dm })
    if (data?.ok && data.masterUrl) {
      primary = {
        uuid: data.uuid,
        masterUrl: data.masterUrl,
        method: data.method || 'py-curl-cffi',
        sourceUrl: data.sourceUrl,
        dm: data.dm || dm || undefined,
      }
    } else {
      const err = new Error(data?.error || 'py resolve failed')
      err.details = data?.details
      throw err
    }
  } catch (pyErr) {
    primaryErr = pyErr
    try {
      primary = await resolveStreamNaive(id, dm)
    } catch (naiveErr) {
      primaryErr = naiveErr
    }
  }
  // MissAV resolve can succeed while its CDN origin 503s (new titles);
  // verify the playlist and fall back to other providers when it is down.
  if (primary && (await playlistOk(primary.masterUrl))) return primary
  try {
    return await resolveViaFallbacks(id)
  } catch (fallbackErr) {
    if (primary) return primary
    const err = new Error(primaryErr?.message || fallbackErr.message)
    err.code = 'PARSE'
    err.details = [primaryErr?.details, fallbackErr.details].filter(Boolean).join(' | ')
    throw err
  }
}
