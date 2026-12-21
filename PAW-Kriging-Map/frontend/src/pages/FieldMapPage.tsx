import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { usePreferences } from '../app/preferences'
import {
  Activity,
  Bell,
  ChartNoAxesCombined,
  Cpu,
  Crosshair,
  Droplets,
  Eye,
  KeyRound,
  Layers,
  MapPin,
  Radio,
  Settings2,
  SlidersHorizontal,
} from 'lucide-react'
import { FieldMap } from '../features/field-map/FieldMap'
import { SelectionCard } from '../features/field-map/SelectionCard'
import { MapDrawer } from '../features/field-map/MapDrawer'
import type { DrawerTab } from '../features/field-map/MapDrawer'
import {
  bootstrapViewer,
  clearLanAuth,
  createFieldRepository,
  saveLanAuth,
  ViewerAuthRequiredError,
  waitForRetry,
} from '../features/field-map/repository'
import { EMPTY, filterPoints, mergePoints } from '../features/field-map/data'
import { formatDMS, GIS_GRADIENT_CSS, krigingModelLabel } from '../features/field-map/geo'
import type {
  Connection,
  HoverState,
  Imagery,
  InterpolationMeta,
  KrigingOverlayState,
  PlotClickResult,
  Points,
  Snapshot,
} from '../features/field-map/types'
import { metricConfig } from '../features/environmental-layers/config'
import { metrics } from '../types/domain'
import type { Metric } from '../types/domain'

const VALID_PANELS: readonly DrawerTab[] = ['nodes', 'history', 'alerts', 'kriging', 'settings']

export function FieldMapPage() {
  const { thresholds } = usePreferences()
  const [searchParams, setSearchParams] = useSearchParams()
  const [connection, setConnection] = useState<Connection>()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [points, setPoints] = useState<Points>(EMPTY)
  const [imagery, setImagery] = useState<Imagery>()

  const [streamLive, setStreamLive] = useState(false)
  const [status, setStatus] = useState('Đang kết nối khu quan trắc…')
  const [error, setError] = useState('')

  // Mặc định hiển thị Độ ẩm đất (phù hợp với dữ liệu nội suy Kriging & 9 trạm từ App 2)
  const [metric, setMetric] = useState<Metric>('soil_moisture')
  const [depth, setDepth] = useState('20')
  const [krigingEnabled, setKrigingEnabled] = useState(true)
  const [varianceEnabled, setVarianceEnabled] = useState(false)
  const [opacity, setOpacity] = useState(0.8)
  const [showHistoryPoints, setShowHistoryPoints] = useState(false)
  const [showNodeLabels, setShowNodeLabels] = useState(false)
  const [controlsExpanded, setControlsExpanded] = useState(false)

  // Hộp thoại nhập Bearer token khi truy cập qua LAN/Production
  const [authRequired, setAuthRequired] = useState(false)
  const [authNonce, setAuthNonce] = useState(0)
  const [lanFarmId, setLanFarmId] = useState('DOI-CHE')
  const [lanToken, setLanToken] = useState('')

  // Lớp ảnh raster Kriging, lớp sai số & metadata mô hình LOOCV
  const [krigingOverlay, setKrigingOverlay] = useState<KrigingOverlayState | null>(null)
  const [varianceOverlay, setVarianceOverlay] = useState<KrigingOverlayState | null>(null)
  const [krigingMeta, setKrigingMeta] = useState<InterpolationMeta | null>(null)
  const blobUrlRef = useRef<string | null>(null)
  const varianceBlobUrlRef = useRef<string | null>(null)

  // Trạng thái tương tác bấm trạm / bấm ô đất / rê chuột HUD
  const [selectedNodeId, setSelectedNodeId] = useState<string>()
  const [selectedPlotId, setSelectedPlotId] = useState<string>()
  const [clickedCoord, setClickedCoord] = useState<{ lat: number; lng: number } | null>(null)
  const [plotState, setPlotState] = useState<{
    key: string | null
    result: PlotClickResult | null
  }>({ key: null, result: null })
  const [hover, setHover] = useState<HoverState | null>(null)
  const [focusTarget, setFocusTarget] = useState<{ lat: number; lng: number; nonce: number } | null>(
    null,
  )

  // Ngăn kéo trượt cho các tính năng phụ của App 1 (Trạm, Lịch sử, Cảnh báo, Thống kê Kriging)
  const urlPanel = searchParams.get('panel') as DrawerTab | null
  const validUrlPanel = urlPanel && VALID_PANELS.includes(urlPanel) ? urlPanel : null
  const [lastUrlPanel, setLastUrlPanel] = useState<DrawerTab | null>(validUrlPanel)
  const [drawerOpen, setDrawerOpen] = useState(Boolean(validUrlPanel))
  const [drawerTab, setDrawerTab] = useState<DrawerTab>(validUrlPanel ?? 'nodes')

  if (validUrlPanel !== lastUrlPanel) {
    setLastUrlPanel(validUrlPanel)
    if (validUrlPanel) {
      setDrawerTab(validUrlPanel)
      setDrawerOpen(true)
    }
  }

  // Kết nối API + SSE realtime của App 1
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    const apply = (data: Snapshot) => {
      setSnapshot(data)
      if (data.map_points) setPoints((old) => mergePoints(old, data.map_points!))
    }
    let historyLoading = false
    let connectedOnce = false
    let repo: ReturnType<typeof createFieldRepository>

    async function loadHistory() {
      if (historyLoading) return
      historyLoading = true
      try {
        while (!signal.aborted) {
          try {
            await repo.history(signal, (page) => {
              if (!signal.aborted) setPoints((old) => mergePoints(old, page))
            })
            if (!signal.aborted) setError('')
            return
          } catch {
            if (signal.aborted) return
            setError('Chưa đồng bộ đầy đủ lịch sử. Hệ thống đang tự thử lại.')
            await waitForRetry(signal)
          }
        }
      } finally {
        historyLoading = false
      }
    }

    async function start() {
      while (!signal.aborted) {
        try {
          const config = await bootstrapViewer(signal)
          repo = createFieldRepository(config)
          const [data, image] = await Promise.all([repo.snapshot(signal), repo.imagery(signal)])
          if (signal.aborted) return
          setConnection(config)
          apply(data)
          setImagery(image ?? undefined)
          await loadHistory()
          setError('')
          await repo.subscribe(signal, apply, (message) => {
            if (signal.aborted) return
            const live = message.startsWith('Đang nhận')
            setStreamLive(live)
            if (live) {
              setError('')
              if (connectedOnce) {
                void loadHistory().catch(() =>
                  setError('Chưa đồng bộ đầy đủ lịch sử. Hệ thống đang tự thử lại.'),
                )
              }
              connectedOnce = true
            }
            setStatus(live ? 'Đang cập nhật' : message)
          }, data.cursor)
        } catch (err) {
          if (signal.aborted) return
          if (err instanceof ViewerAuthRequiredError) {
            setAuthRequired(true)
            setStreamLive(false)
            setStatus('Yêu cầu xác thực LAN')
            setError('')
            return
          }
          setStreamLive(false)
          setStatus('Mất kết nối — đang thử lại…')
          setError(err instanceof Error ? err.message : 'Không kết nối được máy chủ PAW.')
        }
        await waitForRetry(signal)
      }
    }

    void start()
    return () => controller.abort()
  }, [authNonce])

  // Tự động chọn độ sâu hợp lệ khi snapshot vừa nạp hoặc khi đổi chỉ số
  const depths = useMemo(
    () =>
      [
        ...new Set(
          snapshot?.sensors
            .filter((s) => s.metric === metric && s.depth_cm !== null)
            .map((s) => s.depth_cm!) ?? [],
        ),
      ].sort((a, b) => a - b),
    [snapshot, metric],
  )

  const activeDepth =
    metric.startsWith('soil_') && depths.length > 0
      ? depths.some((d) => String(d) === depth)
        ? depth
        : String(depths[0])
      : depth
  const activeDepthParam = metric.startsWith('soil_') && depths.length > 0 ? activeDepth : undefined
  const hasSnapshot = Boolean(snapshot)
  const snapshotCursor = snapshot?.cursor ?? 0

  // Tải metadata & ảnh PNG raster Ordinary Kriging từ backend mỗi khi đổi chỉ số / độ sâu / dữ liệu mới
  useEffect(() => {
    if (!connection || !hasSnapshot) return
    const controller = new AbortController()
    const repo = createFieldRepository(connection)

    const activeScale = thresholds[metric]
    const rasterVersion = `${snapshotCursor}-${activeScale.min}-${activeScale.max}`

    repo
      .interpolationMeta(controller.signal, metric, activeDepthParam, activeScale)
      .then((meta) => {
        if (!controller.signal.aborted) setKrigingMeta(meta)
      })
      .catch(() => {
        if (!controller.signal.aborted) setKrigingMeta(null)
      })

    if (krigingEnabled) {
      repo
        .interpolationRaster(
          controller.signal,
          metric,
          activeDepthParam,
          320,
          activeScale,
          rasterVersion,
          'value',
        )
        .then((res) => {
          if (controller.signal.aborted) {
            URL.revokeObjectURL(res.blobUrl)
            return
          }
          if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current)
          blobUrlRef.current = res.blobUrl
          if (res.bounds) {
            setKrigingOverlay({ imageUrl: res.blobUrl, bounds: res.bounds })
          } else {
            setKrigingOverlay(null)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setKrigingOverlay(null)
        })
    }

    if (varianceEnabled) {
      repo
        .interpolationRaster(
          controller.signal,
          metric,
          activeDepthParam,
          240,
          activeScale,
          `${rasterVersion}-var`,
          'variance',
        )
        .then((res) => {
          if (controller.signal.aborted) {
            URL.revokeObjectURL(res.blobUrl)
            return
          }
          if (varianceBlobUrlRef.current) URL.revokeObjectURL(varianceBlobUrlRef.current)
          varianceBlobUrlRef.current = res.blobUrl
          if (res.bounds) {
            setVarianceOverlay({ imageUrl: res.blobUrl, bounds: res.bounds })
          } else {
            setVarianceOverlay(null)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setVarianceOverlay(null)
        })
    }

    return () => controller.abort()
  }, [
    connection,
    hasSnapshot,
    snapshotCursor,
    metric,
    activeDepthParam,
    krigingEnabled,
    varianceEnabled,
    thresholds,
  ])

  // Giải phóng blob URL khi unmount
  useEffect(() => {
    return () => {
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current)
      if (varianceBlobUrlRef.current) URL.revokeObjectURL(varianceBlobUrlRef.current)
    }
  }, [])

  const plotRequestKey =
    connection && clickedCoord && selectedPlotId && !selectedNodeId
      ? `${connection.farmId}|${selectedPlotId}|${clickedCoord.lat}|${clickedCoord.lng}|${metric}|${activeDepthParam ?? ''}|${snapshotCursor}`
      : null
  const plotLoading = Boolean(plotRequestKey && plotState.key !== plotRequestKey)
  const plotResult = plotRequestKey && plotState.key === plotRequestKey ? plotState.result : null

  // Gọi API nội suy Kriging khi người dùng bấm vào ô đất hoặc khi đổi chỉ số/độ sâu/dữ liệu mới
  useEffect(() => {
    if (!plotRequestKey || !connection || !clickedCoord) return
    const controller = new AbortController()
    const repo = createFieldRepository(connection)
    repo
      .interpolationValue(
        controller.signal,
        clickedCoord.lat,
        clickedCoord.lng,
        metric,
        activeDepthParam,
      )
      .then((res) => {
        if (!controller.signal.aborted) {
          setPlotState({ key: plotRequestKey, result: res.in_field ? res : null })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPlotState({ key: plotRequestKey, result: null })
          setError('Không tính được giá trị nội suy tại điểm vừa bấm.')
        }
      })
    return () => controller.abort()
  }, [plotRequestKey, connection, clickedCoord, metric, activeDepthParam])

  const visiblePoints = useMemo(
    () => filterPoints(points, metric, activeDepth),
    [points, metric, activeDepth],
  )

  const selectedNode = useMemo(
    () => snapshot?.nodes.find((n) => n.id === selectedNodeId),
    [snapshot, selectedNodeId],
  )

  const handleSelectNode = useCallback(
    (nodeId: string) => {
      setSelectedNodeId(nodeId)
      setSelectedPlotId(undefined)
      setClickedCoord(null)
      const node = snapshot?.nodes.find((n) => n.id === nodeId)
      if (node?.position) {
        setFocusTarget({
          lat: node.position.latitude,
          lng: node.position.longitude,
          nonce: Date.now(),
        })
      }
    },
    [snapshot],
  )

  const handleClickPlot = useCallback((lat: number, lng: number, plotId: string) => {
    setSelectedNodeId(undefined)
    setSelectedPlotId(plotId)
    setClickedCoord({ lat, lng })
  }, [])

  function handleClearSelection() {
    setSelectedNodeId(undefined)
    setSelectedPlotId(undefined)
    setClickedCoord(null)
  }

  function openDrawer(tab: DrawerTab) {
    setDrawerTab(tab)
    setDrawerOpen(true)
  }

  const activeCfg = metricConfig[metric]
  const alertsCount = useMemo(
    () => new Set((snapshot?.alerts ?? []).map((a) => a.node_id)).size,
    [snapshot?.alerts],
  )
  const scaleMin = thresholds[metric].min
  const scaleMax = thresholds[metric].max

  return (
    <main className="paw-fullscreen-shell" aria-label="Bản đồ quan trắc toàn màn hình PAW">
      {/* KHUNG BẢN ĐỒ TOÀN MÀN HÌNH 100VW x 100VH */}
      <div className="paw-fullscreen-stage" id="paw-satellite-region" aria-label="Khu vực bản đồ vệ tinh">
        {connection && snapshot && imagery ? (
          <FieldMap
            config={connection}
            snapshot={snapshot}
            points={visiblePoints}
            imagery={imagery}
            metric={metric}
            depth={activeDepth}
            scale={thresholds[metric]}
            krigingEnabled={krigingEnabled}
            krigingOverlay={krigingOverlay}
            varianceEnabled={varianceEnabled}
            varianceOverlay={varianceOverlay}
            opacity={opacity}
            showHistoryPoints={showHistoryPoints}
            showNodeLabels={showNodeLabels}
            selectedNodeId={selectedNodeId}
            selectedPlotId={selectedPlotId}
            clickedCoord={clickedCoord}
            focusTarget={focusTarget}
            onError={setError}
            onSelectNode={handleSelectNode}
            onClickPlot={handleClickPlot}
            onHover={setHover}
          />
        ) : authRequired ? (
          <div className="paw-fullscreen-empty">
            <form
              className="paw-lan-auth-card"
              onSubmit={(e) => {
                e.preventDefault()
                if (!lanFarmId.trim() || !lanToken.trim()) return
                saveLanAuth(lanFarmId, lanToken)
                setAuthRequired(false)
                setAuthNonce((n) => n + 1)
              }}
            >
              <KeyRound size={28} />
              <h1>Kết nối máy chủ PAW (LAN / Production)</h1>
              <p>
                Nhập mã khu quan trắc và Bearer Token được quản trị viên cấp để truy cập dữ liệu.
              </p>
              <label className="paw-drawer-field">
                Mã khu quan trắc (Farm ID)
                <input
                  value={lanFarmId}
                  onChange={(e) => setLanFarmId(e.target.value)}
                  required
                />
              </label>
              <label className="paw-drawer-field">
                Bearer Token
                <input
                  type="password"
                  value={lanToken}
                  onChange={(e) => setLanToken(e.target.value)}
                  placeholder="Dán token viewer hoặc operator…"
                  required
                />
              </label>
              <button type="submit" className="paw-btn-primary">
                Kết nối bản đồ
              </button>
            </form>
          </div>
        ) : (
          <div className="paw-fullscreen-empty" role="status">
            <MapPin size={34} />
            <h1>
              {connection && snapshot
                ? 'Chưa cài đặt dữ liệu ảnh vệ tinh khu vực'
                : 'Đang kết nối bản đồ quan trắc PAW…'}
            </h1>
            <p>
              {connection && snapshot
                ? 'Kiểm tra file ban-do-6.mbtiles trong backend/data/imagery/.'
                : 'Bản đồ offline và dữ liệu nội suy Ordinary Kriging đang được tải.'}
            </p>
          </div>
        )}
      </div>

      {/* CẢNH BÁO LỖI MẠNG / HỆ THỐNG (NỔI GỌN PHÍA TRÊN GIỮA) */}
      {error && (
        <div className="paw-floating-alert" role="alert">
          {error}
        </div>
      )}

      {/* GÓC TRÊN-TRÁI: BỘ CHUYỂN CHỈ SỐ + BẬT/TẮT NỘI SUY KRIGING (PHONG CÁCH NỀN TRẮNG GỌN) */}
      <section className="paw-float-top-left" aria-label="Điều khiển lớp nội suy">
        <div className="paw-metric-bar" role="group" aria-label="Chọn chỉ số môi trường">
          {metrics.map((m) => {
            const Icon = metricConfig[m].icon
            return (
              <button
                key={m}
                className={`paw-metric-pill ${metric === m ? 'active' : ''}`}
                aria-pressed={metric === m}
                onClick={() => setMetric(m)}
              >
                <Icon size={15} />
                <span>{metricConfig[m].label}</span>
              </button>
            )
          })}
        </div>

        <div className="paw-kriging-bar">
          <button
            className={`paw-kriging-toggle ${krigingEnabled ? 'active' : ''}`}
            aria-pressed={krigingEnabled}
            onClick={() => setKrigingEnabled((v) => !v)}
          >
            <Layers size={15} />
            <span>{krigingEnabled ? 'Đang bật nội suy Kriging' : 'Bật nội suy Kriging'}</span>
          </button>

          {krigingMeta?.model && (
            <button
              className="paw-rmse-chip"
              onClick={() => openDrawer('kriging')}
              title="Xem bảng so sánh LOOCV RMSE"
            >
              <Cpu size={13} />
              <span>
                {krigingModelLabel(krigingMeta.model)}
                {krigingMeta.best_rmse !== null ? ` · RMSE ${krigingMeta.best_rmse}` : ''}
              </span>
            </button>
          )}

          <button
            className={`paw-icon-pill ${controlsExpanded ? 'active' : ''}`}
            onClick={() => setControlsExpanded((v) => !v)}
            aria-expanded={controlsExpanded}
            aria-label="Tùy chỉnh lớp phủ"
            title="Tùy chỉnh độ đậm & độ sâu"
          >
            <SlidersHorizontal size={15} />
          </button>
        </div>

        {controlsExpanded && (
          <div className="paw-popover-panel">
            {metric.startsWith('soil_') && depths.length > 0 && (
              <label className="paw-popover-field">
                <span>Độ sâu đầu dò (cm)</span>
                <select value={activeDepth} onChange={(e) => setDepth(e.target.value)}>
                  {depths.map((d) => (
                    <option key={d} value={d}>
                      {d} cm
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="paw-popover-field">
              <span>Độ đậm lớp Kriging ({Math.round(opacity * 100)}%)</span>
              <input
                type="range"
                aria-label="Độ đậm lớp Kriging"
                min="0.1"
                max="1"
                step="0.05"
                value={opacity}
                onChange={(e) => setOpacity(Number(e.target.value))}
              />
            </label>

            <label className="paw-popover-check">
              <input
                type="checkbox"
                checked={varianceEnabled}
                onChange={(e) => setVarianceEnabled(e.target.checked)}
              />
              <Activity size={14} />
              <span>Hiển thị vùng thiếu trạm (sai số σ cao)</span>
            </label>

            <label className="paw-popover-check">
              <input
                type="checkbox"
                checked={showNodeLabels}
                onChange={(e) => setShowNodeLabels(e.target.checked)}
              />
              <Radio size={14} />
              <span>Hiển thị tên trạm</span>
            </label>

            <label className="paw-popover-check">
              <input
                type="checkbox"
                checked={showHistoryPoints}
                onChange={(e) => setShowHistoryPoints(e.target.checked)}
              />
              <Eye size={14} />
              <span>Hiển thị điểm đo lịch sử GPS ({visiblePoints.features.length})</span>
            </label>

            {connection?.token && (
              <button
                type="button"
                className="paw-btn-secondary"
                onClick={() => {
                  clearLanAuth()
                  setAuthRequired(true)
                }}
              >
                <KeyRound size={13} /> Đổi Bearer Token LAN
              </button>
            )}
          </div>
        )}
      </section>

      {/* GÓC TRÊN-PHẢI: TRẠNG THÁI KẾT NỐI + NÚT MỞ NGĂN KÉO TÍNH NĂNG APP 1 */}
      <section className="paw-float-top-right" aria-label="Công cụ và trạng thái">
        <span className={`paw-status-chip ${streamLive ? 'live' : ''}`} role="status">
          <Radio size={13} />
          <span>Offline · {status}</span>
        </span>

        {snapshot && (
          <div className="paw-action-group">
            <button className="paw-action-pill" onClick={() => openDrawer('nodes')}>
              <Radio size={15} />
              <span>Trạm ({snapshot.nodes.length})</span>
            </button>
            <button className="paw-action-pill" onClick={() => openDrawer('history')}>
              <ChartNoAxesCombined size={15} />
              <span>Lịch sử</span>
            </button>
            <button
              className={`paw-action-pill ${alertsCount > 0 ? 'has-alerts' : ''}`}
              onClick={() => openDrawer('alerts')}
            >
              <Bell size={15} />
              <span>Cảnh báo{alertsCount > 0 ? ` (${alertsCount})` : ''}</span>
            </button>
            <button
              className={`paw-action-pill ${drawerOpen && drawerTab === 'settings' ? 'active' : ''}`}
              onClick={() => openDrawer('settings')}
              aria-label="Cài đặt"
              title="Cài đặt ngưỡng màu"
            >
              <Settings2 size={15} />
              <span>Cài đặt</span>
            </button>
          </div>
        )}
      </section>

      {/* GÓC DƯỚI-TRÁI: HUD TỌA ĐỘ DMS + GIÁ TRỊ RÊ CHUỘT + THANG MÀU GIS KIỂU APP 2 */}
      <section className="paw-float-bottom-left" aria-label="Tọa độ và thang màu GIS">
        <div className="paw-gis-legend">
          <div className="paw-gis-legend-head">
            <span>
              <Droplets size={13} /> {activeCfg.label} ({activeCfg.unit})
            </span>
            <span className="paw-legend-hint">Bấm vào ô đất hoặc trạm để xem chi tiết</span>
          </div>
          <div className="paw-gis-bar" style={{ background: GIS_GRADIENT_CSS }} />
          <div className="paw-gis-ticks">
            <span>{scaleMin}</span>
            <span>{Number(((scaleMin + scaleMax) / 2).toFixed(1))}</span>
            <span>{scaleMax}</span>
          </div>
        </div>

        <div className="paw-coord-hud">
          <span className="paw-coord-part">
            <Crosshair size={13} />
            <span>
              Lng: <b>{formatDMS(hover?.lng, false)}</b>, Lat: <b>{formatDMS(hover?.lat, true)}</b>
            </span>
          </span>
          {hover?.inField && hover.previewValue !== null && (
            <span className="paw-hover-val">
              <Droplets size={13} />
              <span>
                Ước tính nhanh: <b>{hover.previewValue.toFixed(1)} {activeCfg.unit}</b>
              </span>
            </span>
          )}
        </div>
      </section>

      {/* GÓC DƯỚI-PHẢI: THẺ CHI TIẾT NỔI KHI BẤM Ô ĐẤT (CẢ 2 PHẦN) HOẶC BẤM TRẠM */}
      {snapshot && (
        <div className="paw-float-bottom-right">
          <SelectionCard
            snapshot={snapshot}
            metric={metric}
            depth={activeDepth}
            meta={krigingMeta}
            selectedNode={selectedNode}
            plotResult={plotResult}
            plotLoading={plotLoading}
            onClear={handleClearSelection}
            onSelectNode={handleSelectNode}
          />
        </div>
      )}

      {/* NGĂN KÉO TRƯỢT PHẢI (CHỈ HIỆN KHI BẤM TRẠM / LỊCH SỬ / CẢNH BÁO / KRIGING) */}
      {snapshot && (
        <MapDrawer
          open={drawerOpen}
          tab={drawerTab}
          onTabChange={setDrawerTab}
          onClose={() => {
            setDrawerOpen(false)
            if (searchParams.has('panel')) {
              const next = new URLSearchParams(searchParams)
              next.delete('panel')
              setSearchParams(next, { replace: true })
            }
          }}
          connection={connection}
          snapshot={snapshot}
          points={visiblePoints}
          metric={metric}
          depth={activeDepth}
          imagery={imagery}
          meta={krigingMeta}
          onSelectNode={handleSelectNode}
        />
      )}
    </main>
  )
}
