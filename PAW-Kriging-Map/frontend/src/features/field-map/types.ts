import type { Feature, FeatureCollection, Point, Polygon } from 'geojson'
import type { Metric } from '../../types/domain'

export type Connection = { baseUrl: string; farmId: string; token?: string }

export type Reading = {
  id: string
  node_id: string
  sensor_id: string
  deployment_id: string | null
  plot_id: string | null
  metric: Metric
  unit: string
  depth_cm: number | null
  value: number
  quality: string
  observed_at: string
  received_at: string
  measurement_phase: string
  source: string
  status?: string
  accuracy_m?: number
}

export type MeasurePoint = Feature<Point, Reading>

export type Points = FeatureCollection<Point, Reading> & {
  next_cursor?: string | null
  truncated?: boolean
}

export type SnapshotNode = {
  id: string
  name: string
  connectivity: string
  placement_state: string
  last_seen_at?: string | null
  position: {
    longitude: number
    latitude: number
    accuracy_m?: number
    observed_at?: string
  } | null
  deployment: { id: string; plot_id: string | null } | null
}

export type SnapshotAlert = {
  id: string
  kind: string
  node_id: string
  plot_id: string | null
  sensor_id?: string | null
  measurement_id?: string | null
}

export type Snapshot = {
  schema_version: string
  cursor: number
  reference_time: string
  farm: {
    id: string
    name: string
    source: string
    thresholds: Record<Metric, [number, number]>
  }
  plots: { id: string; name: string; geometry: Polygon }[]
  nodes: SnapshotNode[]
  sensors: { id: string; node_id?: string; metric: Metric; depth_cm: number | null }[]
  latest: Reading[]
  heat_points: (Reading & { longitude: number; latitude: number })[]
  alerts?: SnapshotAlert[]
  map_points?: Points
}

export type Imagery = {
  id: string
  farm_id: string
  attribution: string
  license: string
  license_url: string
  bounds: [number, number, number, number]
  minzoom: number
  maxzoom: number
  format?: string
  tiles: string[]
}

export type GeoBounds = {
  south: number
  north: number
  west: number
  east: number
}

export type InterpolationMeta = {
  metric: Metric
  unit: string
  depth_cm: number | null
  bounds: GeoBounds | null
  scale_min: number
  scale_max: number
  sample_count: number
  model: string | null
  best_rmse: number | null
  rmses: Record<string, number | null>
  engine: string | null
  reference_time: string
}

export type PlotNodeMetric = {
  value: number
  unit: string
  status?: string | null
  depth_cm: number | null
  observed_at?: string | null
}

export type PlotNodeSummary = {
  id: string
  name: string
  connectivity: string | null
  node_kind: 'soil' | 'air'
  position: { latitude: number; longitude: number } | null
  selected_value: number | null
  selected_unit: string | null
  selected_status: string | null
  metrics: Partial<Record<Metric, PlotNodeMetric>>
}

export type PlotSummary = {
  id: string
  name: string
  area_m2: number
  area_ha: number
  bounds: GeoBounds | null
  node_count: number
  valid_count: number
  avg: number | null
  min: number | null
  max: number | null
  status: 'normal' | 'warning' | 'stale' | 'offline' | 'no-data'
  warning_count: number
  alert_count: number
  nodes: PlotNodeSummary[]
}

export type PlotClickResult = {
  lat: number
  lng: number
  in_field: boolean
  metric: Metric
  unit: string
  depth_cm: number | null
  value: number | null
  std_error?: number | null
  point_status: 'normal' | 'warning' | null
  kriging_model: string | null
  rmse: number | null
  rmses: Record<string, number | null>
  sample_count: number
  scale_min: number
  scale_max: number
  plot: PlotSummary | null
}

export type HoverState = {
  lat: number
  lng: number
  inField: boolean
  previewValue: number | null
}

export type KrigingOverlayState = {
  imageUrl: string
  bounds: GeoBounds
}
