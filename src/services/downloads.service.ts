/**
 * Servicio compartido de descargas.
 * Hace fetch client-side a updates.crono.net con cache en memoria
 * y deduplica requests en vuelo.
 */

import { API_BASE_URL, RELEASE_SECTIONS, getStaticDownloadUrl, toDownloadUrl, type DownloadItem, type ReleaseSection } from '../config/downloads'

/**
 * Normaliza SetupUri a la URL pública de descargas.
 * Los releases con launcher estático apuntan siempre a la última versión;
 * el resto reescribe la URI del API al dominio público de downloads.crono.org.
 */
function normalizeItem(item: DownloadItem): DownloadItem {
  item.SetupUri = getStaticDownloadUrl(item.ReleaseName) ?? toDownloadUrl(item.SetupUri)
  return item
}

type CacheEntry<T> = {
  data: T
  expiresAt: number
}

const cache = new Map<string, CacheEntry<any>>()
const inFlight = new Map<string, Promise<any>>()
const CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutos

function getCache<T>(key: string): T | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (Date.now() > entry.expiresAt) {
    cache.delete(key)
    return undefined
  }
  return entry.data as T
}

function setCache<T>(key: string, data: T): void {
  cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS })
}

function withCache<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const cached = getCache<T>(key)
  if (cached) return Promise.resolve(cached)

  const existing = inFlight.get(key)
  if (existing) return existing as Promise<T>

  const promise = factory().then((data) => {
    setCache(key, data)
    return data
  }).finally(() => {
    inFlight.delete(key)
  })

  inFlight.set(key, promise)
  return promise
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '')
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`)
  }
  const text = stripBom(await response.text())
  return JSON.parse(text) as T
}

/**
 * Devuelve el historial completo de un producto.
 * Ordenado por fecha descendente.
 */
export function fetchHistory(productReleaseName: string): Promise<DownloadItem[]> {
  const cacheKey = `history:${productReleaseName}`
  return withCache(cacheKey, async () => {
    const items = await fetchJson<DownloadItem[]>(`${API_BASE_URL}/${productReleaseName}/history.json`)
    items.sort((a, b) => new Date(b.Date).getTime() - new Date(a.Date).getTime())
    return items.map(normalizeItem)
  })
}

/**
 * Devuelve el último release de cada producto.
 */
export function fetchLastReleases(): Promise<DownloadItem[]> {
  return withCache('last', async () => (await fetchJson<DownloadItem[]>(`${API_BASE_URL}/last.json`)).map(normalizeItem))
}

/**
 * Devuelve los últimos releases de una sección (StandardRelease, ServerRelease, etc.).
 */
export async function fetchSectionReleases(section: ReleaseSection): Promise<DownloadItem[]> {
  const releaseNames = RELEASE_SECTIONS[section]
  const all = await fetchLastReleases()
  const items = await Promise.all(releaseNames.map(async name => {
    const found = all.find(item => item.ReleaseName === name)
    if (found) return found
    // Releases que no publica last.json (p.ej. CLIs): se toma el más reciente de su historial
    try {
      return (await fetchHistory(name))[0]
    } catch (e) {
      console.warn(`fetchSectionReleases: sin historial para ${name}`, e)
      return undefined
    }
  }))
  return items.filter((item): item is DownloadItem => item !== undefined)
}
