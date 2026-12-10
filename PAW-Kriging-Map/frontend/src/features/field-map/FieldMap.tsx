import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection, Point, Polygon } from 'geojson'
import type { GeoJSONSource, MapMouseEvent } from 'maplibre-gl'
import { Map, MapControls } from '../../components/mapcn/Map'
import { useMap } from '../../components/mapcn/context'
import type {
  Connection,
  HoverState,
  Imagery,
  KrigingOverlayState,
  Points,
  Snapshot,
} from './types'
import type { Metric } from '../../types/domain'
import {
  estimateValueOnHover,
  extractValidSamples,
  geojsonRingToLatLng,
  getNodeKind,
  isPointInPolygon,
} from './geo'
import { readHeaders } from './repository'

export type FieldMapProps = {
  config: Connection
  snapshot: Snapshot
  points: Points
  imagery: Imagery | undefined
  metric: Metric
  depth: string
  krigingEnabled: boolean
  krigingOverlay: KrigingOverlayState | null
  opacity: number
  showHistoryPoints: boolean
  selectedNodeId: string | undefined
  selectedPlotId: string | undefined
  clickedCoord: { lat: number; lng: number } | null
  focusTarget?: { lat: number; lng: number; nonce: number } | null
  onError: (message: string) => void
  onSelectNode: (nodeId: string) => void
  onClickPlot: (lat: number, lng: number, plotId: string) => void
  onHover?: (hover: HoverState | null) => void
}

export const FieldMap = memo(function FieldMap(props: FieldMapProps) {
  const origin = useMemo(() => new URL(props.config.baseUrl).origin, [props.config.baseUrl])
  return (
    <Map
      onError={props.onError}
      transformRequest={(url) => {
        if (url.startsWith('blob:') || url.startsWith('data:')) return { url }
        const parsed = new URL(url, location.origin)
        if (parsed.origin !== origin)
          throw new Error('Bản đồ offline từ chối nguồn ngoài máy chủ PAW.')
        return { url: parsed.href, headers: readHeaders(props.config) }
      }}
    >
      <MapLayers {...props} />
    </Map>
  )
})

function MapLayers(props: FieldMapProps) {
  const { map, isLoaded } = useMap()
  const fitted = useRef(false)
  const opacityRef = useRef(props.opacity)
  useEffect(() => {
    opacityRef.current = props.opacity
  }, [props.opacity])
  const [cameraStatus, setCameraStatus] = useState('')

  const latestRef = useRef({
    snapshot: props.snapshot,
    metric: props.metric,
    depth: props.depth,
    onSelectNode: props.onSelectNode,
    onClickPlot: props.onClickPlot,
    onHover: props.onHover,
  })
  useEffect(() => {
    latestRef.current = {
      snapshot: props.snapshot,
      metric: props.metric,
      depth: props.depth,
      onSelectNode: props.onSelectNode,
      onClickPlot: props.onClickPlot,
      onHover: props.onHover,
    }
  }, [props.snapshot, props.metric, props.depth, props.onSelectNode, props.onClickPlot, props.onHover])

  const plotRings = useMemo(
    () =>
      props.snapshot.plots.map((p) => ({
        id: p.id,
        ring: geojsonRingToLatLng(p.geometry.coordinates),
      })),
    [props.snapshot.plots],
  )
  const plotRingsRef = useRef(plotRings)
  useEffect(() => {
    plotRingsRef.current = plotRings
  }, [plotRings])

  const hoverSamples = useMemo(
    () => extractValidSamples(props.snapshot, props.metric, props.depth),
    [props.snapshot, props.metric, props.depth],
  )
  const hoverSamplesRef = useRef(hoverSamples)
  useEffect(() => {
    hoverSamplesRef.current = hoverSamples
  }, [hoverSamples])

  // Khởi tạo toàn bộ nguồn & lớp bản đồ (ô đất, điểm lịch sử, trạm cảm biến halo/core, điểm vừa bấm)
  useEffect(() => {
    if (!map || !isLoaded) return

    const sources = ['field-plots', 'field-points', 'field-nodes', 'field-click-point']
    for (const id of sources) {
      map.addSource(id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    }

    // Vùng phủ nhẹ ô đất để bấm tương tác (kiểu App 2)
    map.addLayer({
      id: 'field-plots-fill',
      type: 'fill',
      source: 'field-plots',
      paint: {
        'fill-color': ['case', ['==', ['get', 'selected'], true], '#facc15', '#10b981'],
        'fill-opacity': ['case', ['==', ['get', 'selected'], true], 0.14, 0.08],
      },
    })

    // Ranh giới ô đất nét đứt vàng nổi bật kiểu App 2
    map.addLayer({
      id: 'field-plots-line',
      type: 'line',
      source: 'field-plots',
      paint: {
        'line-color': ['case', ['==', ['get', 'selected'], true], '#fde047', '#facc15'],
        'line-width': ['case', ['==', ['get', 'selected'], true], 4, 3],
        'line-dasharray': [3, 2],
      },
    })

    // Các điểm đo lịch sử GPS (tùy chọn hiển thị)
    map.addLayer({
      id: 'field-points',
      type: 'circle',
      source: 'field-points',
      paint: {
        'circle-radius': 4.5,
        'circle-color': ['case', ['==', ['get', 'quality'], 'valid'], '#0f766e', '#b45309'],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1.5,
        'circle-opacity': 0.85,
      },
    })

    // Vòng sáng halo trạm cảm biến (kiểu App 2: xanh lá cho đất, xanh dương cho không khí)
    map.addLayer({
      id: 'field-nodes-halo',
      type: 'circle',
      source: 'field-nodes',
      paint: {
        'circle-radius': ['case', ['==', ['get', 'selected'], true], 22, 15],
        'circle-color': ['case', ['==', ['get', 'kind'], 'air'], '#0284c7', '#059669'],
        'circle-stroke-color': [
          'case',
          ['==', ['get', 'selected'], true],
          '#facc15',
          ['case', ['==', ['get', 'kind'], 'air'], '#0284c7', '#059669'],
        ],
        'circle-stroke-width': ['case', ['==', ['get', 'selected'], true], 3, 1],
        'circle-opacity': ['case', ['==', ['get', 'selected'], true], 0.45, 0.3],
      },
    })

    // Tâm marker trạm cảm biến
    map.addLayer({
      id: 'field-nodes-core',
      type: 'circle',
      source: 'field-nodes',
      paint: {
        'circle-radius': ['case', ['==', ['get', 'selected'], true], 10, 8],
        'circle-color': ['case', ['==', ['get', 'kind'], 'air'], '#0284c7', '#059669'],
        'circle-stroke-color': ['case', ['==', ['get', 'selected'], true], '#fef08a', '#ffffff'],
        'circle-stroke-width': ['case', ['==', ['get', 'selected'], true], 3, 2],
        'circle-opacity': ['case', ['==', ['get', 'connectivity'], 'offline'], 0.55, 1],
      },
    })

    // Điểm đánh dấu vị trí vừa bấm trên ô đất để đối chiếu giá trị Kriging
    map.addLayer({
      id: 'field-click-point-ring',
      type: 'circle',
      source: 'field-click-point',
      paint: {
        'circle-radius': 13,
        'circle-color': '#2563eb',
        'circle-opacity': 0.22,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    })
    map.addLayer({
      id: 'field-click-point-core',
      type: 'circle',
      source: 'field-click-point',
      paint: {
        'circle-radius': 5,
        'circle-color': '#2563eb',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    })

    const handleClick = (event: MapMouseEvent) => {
      // Ưu tiên chọn trạm cảm biến nếu bấm trúng marker trạm
      if (typeof map.queryRenderedFeatures === 'function') {
        const nodeHits = map.queryRenderedFeatures(event.point, {
          layers: ['field-nodes-core', 'field-nodes-halo'],
        })
        const hitNodeId = nodeHits[0]?.properties?.id
        if (typeof hitNodeId === 'string') {
          latestRef.current.onSelectNode(hitNodeId)
          return
        }
      }

      // Nếu không trúng trạm, kiểm tra có bấm vào bên trong ô đất nào không
      const { lat, lng } = event.lngLat
      for (const item of plotRingsRef.current) {
        if (isPointInPolygon(lat, lng, item.ring)) {
          latestRef.current.onClickPlot(lat, lng, item.id)
          return
        }
      }
    }

    let hoverRaf = 0
    const handleMouseMove = (event: MapMouseEvent) => {
      if (hoverRaf) return
      const { lat, lng } = event.lngLat
      const pt = event.point
      hoverRaf = window.requestAnimationFrame(() => {
        hoverRaf = 0
        let inField = false
        for (const item of plotRingsRef.current) {
          if (isPointInPolygon(lat, lng, item.ring)) {
            inField = true
            break
          }
        }
        const canvas = map.getCanvas?.()
        if (canvas) {
          let onNode = false
          if (typeof map.queryRenderedFeatures === 'function') {
            const hits = map.queryRenderedFeatures(pt, {
              layers: ['field-nodes-core', 'field-nodes-halo'],
            })
            onNode = hits.length > 0
          }
          canvas.style.cursor = onNode || inField ? 'pointer' : ''
        }
        const previewValue = inField ? estimateValueOnHover(lat, lng, hoverSamplesRef.current) : null
        latestRef.current.onHover?.({ lat, lng, inField, previewValue })
      })
    }

    const handleMouseOut = () => {
      latestRef.current.onHover?.(null)
    }

    const handleMoveEnd = () => {
      setCameraStatus(`${map.getZoom().toFixed(1)}×`)
    }

    map.on('click', handleClick)
    map.on('mousemove', handleMouseMove)
    map.on('mouseout', handleMouseOut)
    map.on('moveend', handleMoveEnd)

    return () => {
      if (hoverRaf) window.cancelAnimationFrame(hoverRaf)
      map.off('click', handleClick)
      map.off('mousemove', handleMouseMove)
      map.off('mouseout', handleMouseOut)
      map.off('moveend', handleMoveEnd)
      const layerIds = [
        'field-click-point-core',
        'field-click-point-ring',
        'field-nodes-core',
        'field-nodes-halo',
        'field-points',
        'field-plots-line',
        'field-plots-fill',
        'field-kriging',
      ]
      for (const id of layerIds) {
        if (map.getLayer(id)) map.removeLayer(id)
      }
      for (const id of [...sources, 'field-kriging']) {
        if (map.getSource(id)) map.removeSource(id)
      }
    }
  }, [map, isLoaded])

  // Lớp bản đồ nền vệ tinh offline MBTiles từ App 2 (ban-do-6.mbtiles)
  useEffect(() => {
    if (!map || !isLoaded) return
    if (map.getLayer('paw-satellite')) map.removeLayer('paw-satellite')
    if (map.getSource('paw-satellite')) map.removeSource('paw-satellite')
    if (!props.imagery) return
    const image = props.imagery
    const ext = image.format === 'jpg' || image.format === 'jpeg' ? 'jpg' : 'png'
    const tileUrl = `${props.config.baseUrl}/v1/farms/${encodeURIComponent(props.config.farmId)}/imagery/${encodeURIComponent(image.id)}/{z}/{x}/{y}.${ext}`
    map.addSource('paw-satellite', {
      type: 'raster',
      tiles: [tileUrl],
      tileSize: 256,
      bounds: image.bounds,
      minzoom: image.minzoom,
      maxzoom: Math.min(image.maxzoom, 19),
      attribution: image.attribution,
    })
    const beforeLayer = map.getLayer('field-kriging') ? 'field-kriging' : 'field-plots-fill'
    map.addLayer({ id: 'paw-satellite', type: 'raster', source: 'paw-satellite' }, beforeLayer)
  }, [map, isLoaded, props.imagery, props.config.baseUrl, props.config.farmId])

  // Lớp ảnh raster nội suy Ordinary Kriging sinh từ backend
  useEffect(() => {
    if (!map || !isLoaded) return
    if (map.getLayer('field-kriging')) map.removeLayer('field-kriging')
    if (map.getSource('field-kriging')) map.removeSource('field-kriging')
    if (!props.krigingEnabled || !props.krigingOverlay) return

    const { west, east, north, south } = props.krigingOverlay.bounds
    map.addSource('field-kriging', {
      type: 'image',
      url: props.krigingOverlay.imageUrl,
      coordinates: [
        [west, north],
        [east, north],
        [east, south],
        [west, south],
      ],
    })
    map.addLayer(
      {
        id: 'field-kriging',
        type: 'raster',
        source: 'field-kriging',
        paint: {
          'raster-opacity': opacityRef.current,
          'raster-fade-duration': 0,
        },
      },
      'field-plots-fill',
    )
  }, [map, isLoaded, props.krigingEnabled, props.krigingOverlay])

  // Cập nhật độ đậm lớp ảnh Kriging mượt mà không cần tải lại ảnh
  useEffect(() => {
    if (!map || !isLoaded) return
    if (map.getLayer('field-kriging')) {
      map.setPaintProperty('field-kriging', 'raster-opacity', props.opacity)
    }
  }, [map, isLoaded, props.opacity])

  // Bật/tắt điểm đo lịch sử GPS
  useEffect(() => {
    if (!map || !isLoaded) return
    if (map.getLayer('field-points')) {
      map.setLayoutProperty('field-points', 'visibility', props.showHistoryPoints ? 'visible' : 'none')
    }
  }, [map, isLoaded, props.showHistoryPoints])

  // Đồng bộ GeoJSON cho ô đất, trạm cảm biến, điểm lịch sử và điểm bấm
  useEffect(() => {
    if (!map || !isLoaded) return

    const plots: FeatureCollection<Polygon> = {
      type: 'FeatureCollection',
      features: props.snapshot.plots.map((p) => ({
        type: 'Feature',
        geometry: p.geometry,
        properties: { id: p.id, name: p.name, selected: p.id === props.selectedPlotId },
      })),
    }
    ;(map.getSource('field-plots') as GeoJSONSource | undefined)?.setData(plots)
    ;(map.getSource('field-points') as GeoJSONSource | undefined)?.setData(props.points)

    const nodesGeoJson: FeatureCollection<Point> = {
      type: 'FeatureCollection',
      features: props.snapshot.nodes
        .filter((n) => n.position)
        .map((n) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [n.position!.longitude, n.position!.latitude] },
          properties: {
            id: n.id,
            name: n.name,
            connectivity: n.connectivity,
            kind: getNodeKind(n.id, props.snapshot),
            selected: n.id === props.selectedNodeId,
          },
        })),
    }
    ;(map.getSource('field-nodes') as GeoJSONSource | undefined)?.setData(nodesGeoJson)

    const clickGeoJson: FeatureCollection<Point> = {
      type: 'FeatureCollection',
      features: props.clickedCoord
        ? [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [props.clickedCoord.lng, props.clickedCoord.lat] },
              properties: {},
            },
          ]
        : [],
    }
    ;(map.getSource('field-click-point') as GeoJSONSource | undefined)?.setData(clickGeoJson)
  }, [map, isLoaded, props.snapshot, props.points, props.selectedNodeId, props.selectedPlotId, props.clickedCoord])

  // Di chuyển camera khi người dùng chọn một trạm từ ngăn kéo tìm kiếm
  useEffect(() => {
    if (!map || !isLoaded || !props.focusTarget) return
    if (typeof map.easeTo === 'function') {
      map.easeTo({
        center: [props.focusTarget.lng, props.focusTarget.lat],
        zoom: Math.max(map.getZoom(), 18.8),
        duration: 450,
      })
    }
  }, [map, isLoaded, props.focusTarget])

  function fit() {
    const coords: number[][] = []
    for (const p of props.snapshot.plots) {
      for (const ring of p.geometry.coordinates) coords.push(...ring)
    }
    if (!coords.length) {
      for (const n of props.snapshot.nodes) {
        if (n.position) coords.push([n.position.longitude, n.position.latitude])
      }
    }
    if (!coords.length && props.imagery) {
      const [w, s, e, n] = props.imagery.bounds
      coords.push([w, s], [e, n])
    }
    if (!coords.length || !map) return false
    const xs = coords.map((p) => p[0]!)
    const ys = coords.map((p) => p[1]!)
    map.fitBounds(
      [
        [Math.min(...xs), Math.min(...ys)],
        [Math.max(...xs), Math.max(...ys)],
      ],
      { padding: { top: 96, bottom: 96, left: 64, right: 64 }, maxZoom: 19, duration: 0 },
    )
    return true
  }

  useEffect(() => {
    if (map && isLoaded && !fitted.current) fitted.current = fit()
  })

  return (
    <>
      <MapControls onFit={fit} />
      {cameraStatus && <span className="field-camera-status">{cameraStatus}</span>}
    </>
  )
}
