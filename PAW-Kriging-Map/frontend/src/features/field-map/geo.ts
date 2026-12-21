import type { Metric } from '../../types/domain'
import type { Snapshot } from './types'

export const GIS_GRADIENT_CSS =
  'linear-gradient(90deg, rgb(239,0,0) 0%, rgb(239,68,68) 15%, rgb(239,128,68) 30%, rgb(234,179,8) 45%, rgb(34,197,94) 60%, rgb(14,165,233) 75%, rgb(0,0,255) 100%)'

export function getGisColorCss(value: number, vmin = 40, vmax = 70): string {
  const span = Math.max(vmax - vmin, 1e-6)
  const val = Math.max(vmin, Math.min(vmax, value))
  const ratio = (val - vmin) / span
  let r: number
  let g: number
  let b: number

  if (ratio < 0.15) {
    const t = ratio / 0.15
    r = 239
    g = Math.round(68 * t)
    b = Math.round(68 * t)
  } else if (ratio < 0.3) {
    const t = (ratio - 0.15) / 0.15
    r = 239
    g = Math.round(68 + 60 * t)
    b = 68
  } else if (ratio < 0.45) {
    const t = (ratio - 0.3) / 0.15
    r = Math.round(239 - 5 * t)
    g = Math.round(128 + 51 * t)
    b = Math.round(68 - 60 * t)
  } else if (ratio < 0.6) {
    const t = (ratio - 0.45) / 0.15
    r = Math.round(234 - 200 * t)
    g = Math.round(179 + 18 * t)
    b = Math.round(8 + 86 * t)
  } else if (ratio < 0.75) {
    const t = (ratio - 0.6) / 0.15
    r = Math.round(34 - 20 * t)
    g = Math.round(197 - 32 * t)
    b = Math.round(94 + 139 * t)
  } else {
    const t = (ratio - 0.75) / 0.25
    r = Math.round(14 - 14 * t)
    g = Math.round(165 - 165 * t)
    b = Math.round(233 + 22 * t)
  }

  return `rgb(${r}, ${g}, ${b})`
}

export function formatDMS(coordinate: number | null | undefined, isLatitude: boolean): string {
  if (coordinate === null || coordinate === undefined || Number.isNaN(coordinate)) return '--'
  const abs = Math.abs(coordinate)
  const degrees = Math.floor(abs)
  const minutesFloat = (abs - degrees) * 60
  const minutes = Math.floor(minutesFloat)
  const seconds = ((minutesFloat - minutes) * 60).toFixed(1)
  const direction = isLatitude ? (coordinate >= 0 ? 'N' : 'S') : coordinate >= 0 ? 'E' : 'W'
  return `${degrees}°${minutes}'${seconds}"${direction}`
}

export function geojsonRingToLatLng(coordinates: number[][][]): [number, number][] {
  const outer = coordinates[0]
  if (!outer || outer.length < 3) return []
  const ring: [number, number][] = []
  for (const pt of outer) {
    const lng = pt[0]
    const lat = pt[1]
    if (lng !== undefined && lat !== undefined) {
      ring.push([lat, lng])
    }
  }
  const first = ring[0]
  const last = ring[ring.length - 1]
  if (ring.length >= 2 && first && last && first[0] === last[0] && first[1] === last[1]) {
    ring.pop()
  }
  return ring
}

export function isPointInPolygon(
  lat: number,
  lng: number,
  polygon: readonly (readonly [number, number])[],
): boolean {
  if (polygon.length < 3) return false
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i]
    const pj = polygon[j]
    if (!pi || !pj) continue
    const [yi, xi] = pi
    const [yj, xj] = pj
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  return inside
}

export function estimateValueOnHover(
  lat: number,
  lng: number,
  samples: readonly { lat: number; lng: number; value: number }[],
): number | null {
  if (samples.length === 0) return null
  let numerator = 0
  let denominator = 0
  for (const s of samples) {
    const dx = s.lng - lng
    const dy = s.lat - lat
    const distSq = dx * dx + dy * dy
    if (distSq === 0) return s.value
    const weight = 1 / distSq
    numerator += weight * s.value
    denominator += weight
  }
  return denominator !== 0 ? numerator / denominator : null
}

export function getNodeKind(nodeId: string, snapshot: Snapshot): 'soil' | 'air' {
  const nodeReadings = snapshot.latest.filter((r) => r.node_id === nodeId)
  const hasSoil = nodeReadings.some((r) => r.metric.startsWith('soil_'))
  const hasAir = nodeReadings.some((r) => r.metric.startsWith('air_'))
  if (hasAir && !hasSoil) return 'air'
  if (hasSoil) return 'soil'
  const nodeSensors = snapshot.sensors.filter((s) => s.node_id === nodeId)
  if (
    nodeSensors.some((s) => s.metric.startsWith('air_')) &&
    !nodeSensors.some((s) => s.metric.startsWith('soil_'))
  ) {
    return 'air'
  }
  return 'soil'
}

export function extractValidSamples(
  snapshot: Snapshot,
  metric: Metric,
  depth: string,
): { id: string; lat: number; lng: number; value: number }[] {
  const result: { id: string; lat: number; lng: number; value: number }[] = []
  const seen = new Set<string>()
  for (const pt of snapshot.heat_points) {
    if (pt.metric !== metric) continue
    if (metric.startsWith('soil_') && depth !== '' && String(pt.depth_cm) !== depth) continue
    if (pt.quality !== 'valid') continue
    result.push({ id: pt.node_id, lat: pt.latitude, lng: pt.longitude, value: pt.value })
    seen.add(pt.node_id)
  }
  if (result.length === 0) {
    for (const r of snapshot.latest) {
      if (r.metric !== metric || r.quality !== 'valid') continue
      if (metric.startsWith('soil_') && depth !== '' && String(r.depth_cm) !== depth) continue
      const node = snapshot.nodes.find((n) => n.id === r.node_id)
      if (node?.position && !seen.has(r.node_id)) {
        result.push({
          id: r.node_id,
          lat: node.position.latitude,
          lng: node.position.longitude,
          value: r.value,
        })
        seen.add(r.node_id)
      }
    }
  }
  return result
}

export function statusBadgeLabel(status: string | null | undefined): string {
  switch (status) {
    case 'normal':
      return 'Bình thường'
    case 'warning':
      return 'Cảnh báo ngưỡng'
    case 'stale':
      return 'Dữ liệu cũ'
    case 'offline':
      return 'Mất kết nối'
    case 'moving':
      return 'Đang di chuyển'
    case 'stabilizing':
      return 'Đang ổn định'
    case 'uncalibrated':
      return 'Chưa hiệu chuẩn'
    case 'no-data':
      return 'Chưa có dữ liệu'
    default:
      return 'Không xác định'
  }
}

export function krigingModelLabel(model: string | null | undefined): string {
  switch (model) {
    case 'spherical':
      return 'Spherical'
    case 'exponential':
      return 'Exponential'
    case 'gaussian':
      return 'Gaussian'
    case 'single-station':
      return '1 trạm đơn lẻ'
    case 'constant':
      return 'Đồng nhất'
    default:
      return 'Kriging'
  }
}
