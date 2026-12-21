import type { Metric } from '../../types/domain'
import type {
  Connection,
  GeoBounds,
  Imagery,
  InterpolationMeta,
  PlotClickResult,
  Points,
  Reading,
  Snapshot,
} from './types'

const LAN_AUTH_KEY = 'paw.lan.auth'

export class ViewerAuthRequiredError extends Error {}

export function getSavedLanAuth(): { farmId: string; token: string } | null {
  try {
    const raw = sessionStorage.getItem(LAN_AUTH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { farmId?: string; token?: string }
    if (parsed.farmId?.trim() && parsed.token?.trim()) {
      return { farmId: parsed.farmId.trim(), token: parsed.token.trim() }
    }
  } catch {
    return null
  }
  return null
}

export function saveLanAuth(farmId: string, token: string): void {
  try {
    sessionStorage.setItem(LAN_AUTH_KEY, JSON.stringify({ farmId: farmId.trim(), token: token.trim() }))
  } catch {
    // ignore storage errors in restricted environments
  }
}

export function clearLanAuth(): void {
  try {
    sessionStorage.removeItem(LAN_AUTH_KEY)
  } catch {
    // ignore
  }
}

export async function bootstrapViewer(signal: AbortSignal): Promise<Connection> {
  const baseUrl = (import.meta.env.VITE_PAW_API_URL || location.origin).replace(/\/$/, '')
  const saved = getSavedLanAuth()
  if (saved) {
    return { baseUrl, farmId: saved.farmId, token: saved.token }
  }
  const response = await fetch(`${baseUrl}/v1/viewer-bootstrap`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    cache: 'no-store',
  })
  if (response.status === 403) {
    throw new ViewerAuthRequiredError(
      'Truy cập từ mạng LAN/từ xa yêu cầu mã khu quan trắc và Bearer Token.',
    )
  }
  if (!response.ok)
    throw new Error('Chưa kết nối được máy chủ PAW. Hệ thống đang tự kết nối lại…')
  const data = await response.json()
  if (typeof data.farm_id !== 'string' || !data.farm_id.trim())
    throw new Error('Khu quan trắc chưa sẵn sàng. Vui lòng liên hệ quản trị viên.')
  return { baseUrl, farmId: data.farm_id }
}

export const readHeaders = (config: Connection): Record<string, string> =>
  config.token ? { Authorization: `Bearer ${config.token}` } : {}

export function waitForRetry(signal: AbortSignal, ms = 2000): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export function checkSnapshot(data: unknown): Snapshot {
  const value = data as Snapshot
  if (
    !value ||
    value.schema_version !== '1.0' ||
    !value.farm ||
    value.farm.source !== 'sensor' ||
    !Array.isArray(value.nodes) ||
    !Array.isArray(value.plots) ||
    !Array.isArray(value.heat_points)
  )
    throw new Error('API không đúng hợp đồng GPS thực hoặc đang trả dữ liệu mô phỏng.')
  return value
}

export function createFieldRepository(config: Connection) {
  const base = `${config.baseUrl}/v1/farms/${encodeURIComponent(config.farmId)}`

  async function get(path: string, signal: AbortSignal) {
    const response = await fetch(`${base}${path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: readHeaders(config),
      credentials: 'omit',
    })
    if (!response.ok)
      throw new Error(`API PAW trả HTTP ${response.status}. Kiểm tra quyền và kết nối LAN.`)
    return response.json()
  }

  return {
    async snapshot(signal: AbortSignal) {
      return checkSnapshot(await get('/map', signal))
    },

    async imagery(signal: AbortSignal) {
      return (await get('/imagery/active', signal)).item as Imagery | null
    },

    async interpolationMeta(
      signal: AbortSignal,
      metric: Metric,
      depthCm?: string,
      scale?: { min: number; max: number },
      at?: string,
    ): Promise<InterpolationMeta> {
      const qs = new URLSearchParams({ metric })
      if (metric.startsWith('soil_') && depthCm) qs.set('depth_cm', depthCm)
      if (scale && Number.isFinite(scale.min) && Number.isFinite(scale.max) && scale.max > scale.min) {
        qs.set('vmin', String(scale.min))
        qs.set('vmax', String(scale.max))
      }
      if (at) qs.set('at', at)
      return (await get(`/interpolation/meta?${qs.toString()}`, signal)) as InterpolationMeta
    },

    async interpolationRaster(
      signal: AbortSignal,
      metric: Metric,
      depthCm?: string,
      size = 240,
      scale?: { min: number; max: number },
      version?: string | number,
      mode: 'value' | 'variance' = 'value',
      at?: string,
    ): Promise<{
      blobUrl: string
      bounds: GeoBounds | null
      model: string | null
      rmse: number | null
    }> {
      const qs = new URLSearchParams({ metric, size: String(size), mode })
      if (metric.startsWith('soil_') && depthCm) qs.set('depth_cm', depthCm)
      if (scale && Number.isFinite(scale.min) && Number.isFinite(scale.max) && scale.max > scale.min) {
        qs.set('vmin', String(scale.min))
        qs.set('vmax', String(scale.max))
      }
      if (at) qs.set('at', at)
      if (version !== undefined) qs.set('v', String(version))

      const response = await fetch(`${base}/interpolation/raster.png?${qs.toString()}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers: readHeaders(config),
        credentials: 'omit',
      })
      if (!response.ok) {
        throw new Error(`Không tải được lớp ảnh nội suy Kriging (HTTP ${response.status}).`)
      }
      const south = Number(response.headers.get('X-Bounds-South'))
      const north = Number(response.headers.get('X-Bounds-North'))
      const west = Number(response.headers.get('X-Bounds-West'))
      const east = Number(response.headers.get('X-Bounds-East'))
      const bounds =
        Number.isFinite(south) &&
        Number.isFinite(north) &&
        Number.isFinite(west) &&
        Number.isFinite(east) &&
        north > south &&
        east > west
          ? { south, north, west, east }
          : null
      const model = response.headers.get('X-Kriging-Model') || null
      const rmseRaw = response.headers.get('X-Kriging-RMSE')
      const rmse = rmseRaw && Number.isFinite(Number(rmseRaw)) ? Number(rmseRaw) : null
      const blob = await response.blob()
      return { blobUrl: URL.createObjectURL(blob), bounds, model, rmse }
    },

    async interpolationValue(
      signal: AbortSignal,
      lat: number,
      lng: number,
      metric: Metric,
      depthCm?: string,
      at?: string,
    ): Promise<PlotClickResult> {
      const qs = new URLSearchParams({
        lat: String(lat),
        lng: String(lng),
        metric,
      })
      if (metric.startsWith('soil_') && depthCm) qs.set('depth_cm', depthCm)
      if (at) qs.set('at', at)
      return (await get(`/interpolation/value?${qs.toString()}`, signal)) as PlotClickResult
    },

    async acknowledgeAlert(signal: AbortSignal, alertId: string): Promise<{ id: string; acknowledged_at: string }> {
      const response = await fetch(`${base}/alerts/${encodeURIComponent(alertId)}/acknowledge`, {
        method: 'POST',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: readHeaders(config),
        credentials: 'omit',
      })
      if (response.status === 403 || response.status === 401) {
        throw new Error('Cần Bearer Token quyền Operator để xác nhận cảnh báo trên máy chủ.')
      }
      if (!response.ok) {
        throw new Error(`Không xác nhận được cảnh báo (HTTP ${response.status}).`)
      }
      return response.json()
    },

    async triggerDemoScenario(
      signal: AbortSignal,
      scenario: 'NORMAL' | 'DROUGHT_GRADIENT' | 'LOW_SOIL_MOISTURE' | 'HIGH_AIR_TEMPERATURE' | 'SENSOR_OFFLINE',
    ): Promise<{ scenario: string; updated_nodes: number }> {
      const qs = new URLSearchParams({ scenario })
      const response = await fetch(`${base}/demo/scenario?${qs.toString()}`, {
        method: 'POST',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: readHeaders(config),
        credentials: 'omit',
      })
      if (!response.ok) {
        throw new Error(`Không kích hoạt được kịch bản demo (HTTP ${response.status}).`)
      }
      return response.json()
    },

    async measurements(
      signal: AbortSignal,
      params: { nodeId?: string; plotId?: string; metric?: Metric; limit?: number },
    ): Promise<{ items: Reading[]; next_cursor: string | null }> {
      const qs = new URLSearchParams({ limit: String(params.limit ?? 100) })
      if (params.nodeId) qs.set('node_id', params.nodeId)
      if (params.plotId) qs.set('plot_id', params.plotId)
      if (params.metric) qs.set('metric', params.metric)
      return (await get(`/measurements?${qs.toString()}`, signal)) as {
        items: Reading[]
        next_cursor: string | null
      }
    },

    exportUrl(params: { format: 'csv' | 'geojson'; nodeId?: string; metric?: Metric }): string {
      const qs = new URLSearchParams({ format: params.format })
      if (params.nodeId) qs.set('node_id', params.nodeId)
      if (params.metric) qs.set('metric', params.metric)
      return `${base}/measurements/export?${qs.toString()}`
    },

    async history(signal: AbortSignal, onPage: (points: Points) => void) {
      let cursor: string | null | undefined
      do {
        const points = (await get(
          `/map-points?limit=1000${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`,
          signal,
        )) as Points
        if (points.type !== 'FeatureCollection' || !Array.isArray(points.features))
          throw new Error('Lịch sử GPS không đúng GeoJSON.')
        onPage(points)
        cursor = points.next_cursor
      } while (cursor)
    },

    async subscribe(
      signal: AbortSignal,
      onData: (snapshot: Snapshot) => void,
      onState: (message: string) => void,
      initialCursor = 0,
    ) {
      let retry = 500
      let cursor = Number.isFinite(initialCursor) && initialCursor > 0 ? initialCursor : 0
      while (!signal.aborted) {
        const attempt = new AbortController()
        const offline = () => attempt.abort()
        window.addEventListener('offline', offline)
        let watchdog = setTimeout(() => attempt.abort(), 45000)
        try {
          const response = await fetch(`${base}/events?include_map_points=false&since=${cursor}`, {
            signal: AbortSignal.any([signal, attempt.signal]),
            headers: { ...readHeaders(config), Accept: 'text/event-stream' },
            credentials: 'omit',
          })
          if ([401, 403].includes(response.status))
            throw new AuthError('Quyền truy cập đã hết hoặc bị thu hồi.')
          if (response.status === 409) {
            cursor = 0
            continue
          }
          if (!response.ok || !response.body) throw new Error('Mất kết nối cập nhật PAW.')
          onState('Đang nhận cập nhật trong mạng PAW')
          const reader = response.body.getReader(),
            decoder = new TextDecoder()
          let buffer = ''
          try {
            while (!signal.aborted) {
              const chunk = await reader.read()
              clearTimeout(watchdog)
              watchdog = setTimeout(() => attempt.abort(), 45000)
              if (chunk.done) throw new Error('Luồng cập nhật đã đóng.')
              buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(
                /\r\n/g,
                '\n',
              )
              let end: number
              while ((end = buffer.indexOf('\n\n')) >= 0) {
                const block = buffer.slice(0, end)
                buffer = buffer.slice(end + 2)
                const event = parseEvent(block)
                if (event.event === 'auth.revoked')
                  throw new AuthError('Quyền truy cập đã bị thu hồi.')
                if (event.event === 'snapshot' && event.data) {
                  const snapshot = checkSnapshot(JSON.parse(event.data))
                  cursor = snapshot.cursor
                  onData(snapshot)
                  retry = 500
                }
              }
              if (buffer.length > 16_000_000) throw new Error('Gói SSE vượt kích thước cho phép.')
            }
          } finally {
            await reader.cancel().catch(() => {})
            reader.releaseLock()
          }
        } catch (error) {
          if (signal.aborted) return
          onState(
            error instanceof AuthError
              ? error.message
              : 'Mất luồng cập nhật — dữ liệu có thể đã cũ. Đang kết nối lại…',
          )
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
              signal.removeEventListener('abort', abort)
              resolve()
            }, retry)
            function abort() {
              clearTimeout(timeout)
              resolve()
            }
            signal.addEventListener('abort', abort, { once: true })
          })
          retry = Math.min(retry * 2, 15000)
        } finally {
          clearTimeout(watchdog)
          window.removeEventListener('offline', offline)
          attempt.abort()
        }
      }
    },
  }
}

class AuthError extends Error {}

export function parseEvent(block: string) {
  let event = '',
    data = ''
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trimStart()
  }
  return { event, data }
}
