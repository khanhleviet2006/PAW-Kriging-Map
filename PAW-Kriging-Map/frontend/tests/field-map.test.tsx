import { act, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FieldMap } from '../src/features/field-map/FieldMap'
import { currentHeat, mergePoints, filterPoints, EMPTY } from '../src/features/field-map/data'
import { checkSnapshot, parseEvent } from '../src/features/field-map/repository'
import { formatDMS, isPointInPolygon } from '../src/features/field-map/geo'
import type { Snapshot, Points, Imagery } from '../src/features/field-map/types'

const state = vi.hoisted(() => ({
  maps: [] as unknown[],
  removed: vi.fn(),
  markers: [] as { element: HTMLElement; removed: boolean }[],
  controls: 0,
}))
const { FakeMap } = vi.hoisted(() => {
  class FakeSource {
    setData = vi.fn()
    updateImage = vi.fn()
  }
  class FakeMap {
    sources = new globalThis.Map<string, FakeSource>()
    layers = new Set<string>()
    canvas = document.createElement('canvas')
    constructor() {
      state.maps.push(this)
    }
    on(name: string) {
      if (name === 'load') queueMicrotask(() => this.loaded?.())
      return this
    }
    loaded?: () => void
    off() {}
    remove() {
      state.removed()
    }
    resize() {}
    zoomIn() {}
    zoomOut() {}
    resetNorth = vi.fn()
    addControl() {
      state.controls += 1
    }
    fitBounds = vi.fn()
    easeTo = vi.fn()
    queryRenderedFeatures = vi.fn(() => [])
    getZoom() {
      return 18
    }
    addSource(id: string) {
      this.sources.set(id, new FakeSource())
    }
    getSource(id: string) {
      return this.sources.get(id)
    }
    removeSource(id: string) {
      this.sources.delete(id)
    }
    addLayer(layer: { id: string }) {
      this.layers.add(layer.id)
    }
    getLayer(id: string) {
      return this.layers.has(id)
    }
    removeLayer(id: string) {
      this.layers.delete(id)
    }
    setLayoutProperty = vi.fn()
    setPaintProperty = vi.fn()
    getCanvas() {
      return this.canvas
    }
  }
  return { FakeMap }
})

vi.mock('maplibre-gl', () => ({
  setWorkerUrl: vi.fn(),
  Map: class extends FakeMap {
    on(name: string, ...args: unknown[]) {
      if (name === 'load') this.loaded = args[0] as () => void
      return super.on(name)
    }
  },
  ScaleControl: class {},
  Marker: class {
    record: { element: HTMLElement; removed: boolean }
    constructor(opts?: { element?: HTMLElement }) {
      this.record = { element: opts?.element ?? document.createElement('div'), removed: false }
      state.markers.push(this.record)
    }
    setLngLat() {
      return this
    }
    addTo() {
      return this
    }
    remove() {
      this.record.removed = true
    }
  },
  Popup: class {
    setLngLat() {
      return this
    }
    setDOMContent() {
      return this
    }
    addTo() {
      return this
    }
    on() {
      return this
    }
    off() {}
    remove() {}
  },
}))

const reading = {
  id: 'measure-1',
  node_id: 'NODE-01',
  sensor_id: 'NODE-01-SOIL20',
  deployment_id: 'place-1',
  plot_id: 'O-DAT-01',
  metric: 'soil_moisture' as const,
  unit: '%',
  depth_cm: 20,
  value: 52,
  quality: 'valid',
  observed_at: '2026-11-17T08:00:00Z',
  received_at: '2026-11-17T08:00:01Z',
  measurement_phase: 'PRE_PAW',
  source: 'sensor',
}

const points: Points = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      id: reading.id,
      geometry: { type: 'Point', coordinates: [105.9958, 20.322] },
      properties: reading,
    },
  ],
}

const snapshot: Snapshot = {
  schema_version: '1.0',
  cursor: 1,
  reference_time: '2026-11-17T08:05:00Z',
  farm: {
    id: 'DOI-CHE',
    name: 'Khu quan trắc PAW',
    source: 'sensor',
    thresholds: {
      air_temperature: [18, 32],
      air_humidity: [45, 90],
      soil_moisture: [40, 70],
      soil_ph: [5.5, 7.5],
    },
  },
  plots: [
    {
      id: 'O-DAT-01',
      name: 'Ô đất 01',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [105.995322, 20.322447],
            [105.996089, 20.322758],
            [105.9971, 20.321114],
            [105.996192, 20.320744],
            [105.995322, 20.322447],
          ],
        ],
      },
    },
  ],
  nodes: [
    {
      id: 'NODE-01',
      name: 'Node 01',
      connectivity: 'online',
      placement_state: 'placed',
      position: { longitude: 105.9958, latitude: 20.322 },
      deployment: { id: 'place-1', plot_id: 'O-DAT-01' },
    },
  ],
  sensors: [{ id: 'NODE-01-SOIL20', node_id: 'NODE-01', metric: 'soil_moisture', depth_cm: 20 }],
  latest: [reading],
  heat_points: [{ ...reading, longitude: 105.9958, latitude: 20.322 }],
}

const imagery: Imagery = {
  id: 'ban-do-6',
  farm_id: 'DOI-CHE',
  attribution: 'Offline MBTiles',
  license: 'Local Offline MBTiles',
  license_url: '',
  bounds: [105.99, 20.3171, 105.998, 20.3232],
  minzoom: 14,
  maxzoom: 19,
  format: 'jpg',
  tiles: ['/v1/farms/DOI-CHE/imagery/ban-do-6/{z}/{x}/{y}.jpg'],
}

describe('FieldMap + Kriging overlay', () => {
  it('hiển thị lớp vệ tinh, lớp Kriging và dữ liệu GPS', async () => {
    const { unmount } = render(
      <FieldMap
        config={{ baseUrl: 'http://127.0.0.1:8000', farmId: 'DOI-CHE' }}
        snapshot={snapshot}
        points={points}
        imagery={imagery}
        metric="soil_moisture"
        depth="20"
        krigingEnabled={true}
        krigingOverlay={{
          imageUrl: 'blob:http://127.0.0.1:8000/kriging-test',
          bounds: { south: 20.320744, north: 20.322758, west: 105.995322, east: 105.9971 },
        }}
        opacity={0.8}
        showHistoryPoints={false}
        selectedNodeId={undefined}
        selectedPlotId={undefined}
        clickedCoord={null}
        onError={vi.fn()}
        onSelectNode={vi.fn()}
        onClickPlot={vi.fn()}
      />,
    )
    await waitFor(() => expect(state.maps.length).toBeGreaterThan(0))
    const map = state.maps.at(-1) as { layers: Set<string> }
    await act(async () => {})
    expect(map.layers.has('paw-satellite')).toBe(true)
    expect(map.layers.has('field-kriging')).toBe(true)
    expect(map.layers.has('field-plots-fill')).toBe(true)
    expect(map.layers.has('field-nodes-core')).toBe(true)
    expect(state.controls).toBeGreaterThanOrEqual(1)
    expect(state.markers.some((m) => m.element.textContent?.includes('NODE-01'))).toBe(true)
    unmount()
    expect(state.removed).toHaveBeenCalled()
  })

  it('kiểm tra tiện ích địa lý DMS, Ray Casting và xử lý dữ liệu', () => {
    expect(formatDMS(20.321765, true)).toContain('N')
    expect(formatDMS(105.996175, false)).toContain('E')
    const poly: [number, number][] = [
      [20.322447, 105.995322],
      [20.322758, 105.996089],
      [20.321114, 105.9971],
      [20.320744, 105.996192],
    ]
    expect(isPointInPolygon(20.321765, 105.996175, poly)).toBe(true)
    expect(isPointInPolygon(20.31, 105.99, poly)).toBe(false)
    expect(mergePoints(EMPTY, points).features).toHaveLength(1)
    expect(filterPoints(points, 'soil_moisture', '20').features).toHaveLength(1)
    expect(currentHeat(snapshot, 'soil_moisture', '20').features).toHaveLength(1)
    expect(checkSnapshot(snapshot).farm.id).toBe('DOI-CHE')
    expect(parseEvent('event: snapshot\ndata: {"ok":true}').event).toBe('snapshot')
  })
})
