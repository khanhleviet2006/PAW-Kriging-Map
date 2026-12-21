import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import {
  Bell,
  ChartNoAxesCombined,
  CheckCircle2,
  Cpu,
  Download,
  Play,
  Printer,
  Radio,
  RotateCcw,
  Save,
  Search,
  Settings2,
  X,
} from 'lucide-react'
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { metrics } from '../../types/domain'
import type { Metric } from '../../types/domain'
import { usePreferences } from '../../app/preferences'
import { DEFAULT_THRESHOLDS, metricConfig } from '../environmental-layers/config'
import { displayReading } from './data'
import { getNodeKind, krigingModelLabel, statusBadgeLabel } from './geo'
import { openPrintableReport } from './report'
import type {
  Connection,
  Imagery,
  InterpolationMeta,
  Points,
  Reading,
  Snapshot,
} from './types'
import { createFieldRepository } from './repository'

export type DrawerTab = 'nodes' | 'history' | 'alerts' | 'kriging' | 'settings'

type Props = {
  open: boolean
  tab: DrawerTab
  onTabChange: (tab: DrawerTab) => void
  onClose: () => void
  connection: Connection | undefined
  snapshot: Snapshot
  points: Points
  metric: Metric
  depth: string
  imagery: Imagery | undefined
  meta: InterpolationMeta | null
  onSelectNode: (nodeId: string) => void
}

export function MapDrawer({
  open,
  tab,
  onTabChange,
  onClose,
  connection,
  snapshot,
  points,
  metric,
  depth,
  imagery,
  meta,
  onSelectNode,
}: Props) {
  const { thresholds, setThresholds } = usePreferences()
  const [search, setSearch] = useState('')
  const [historyNode, setHistoryNode] = useState<string>('')
  const [alertFeedback, setAlertFeedback] = useState('')
  const [demoFeedback, setDemoFeedback] = useState('')
  const [demoBusy, setDemoBusy] = useState(false)
  const historyRequestKey =
    open && tab === 'history' && connection
      ? `${connection.baseUrl}|${connection.farmId}|${historyNode}|${metric}`
      : null
  const [historyState, setHistoryState] = useState<{ key: string | null; items: Reading[] }>({
    key: null,
    items: [],
  })
  const historyLoading = Boolean(historyRequestKey && historyState.key !== historyRequestKey)
  const historyItems = useMemo(
    () => (historyState.key === historyRequestKey ? historyState.items : []),
    [historyState, historyRequestKey],
  )

  // Form ngưỡng màu minh họa trong tab Cài đặt
  const [prevThresholds, setPrevThresholds] = useState(thresholds)
  const [draft, setDraft] = useState(() => structuredClone(thresholds))
  const [settingsMsg, setSettingsMsg] = useState('')

  if (prevThresholds !== thresholds) {
    setPrevThresholds(thresholds)
    setDraft(structuredClone(thresholds))
  }

  // Đóng Drawer khi bấm phím Escape mà vẫn giữ nguyên bản đồ
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!historyRequestKey || !connection) return
    const controller = new AbortController()
    const repo = createFieldRepository(connection)
    repo
      .measurements(controller.signal, {
        nodeId: historyNode || undefined,
        metric,
        limit: 80,
      })
      .then((res) => {
        if (!controller.signal.aborted) {
          setHistoryState({ key: historyRequestKey, items: res.items })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setHistoryState({ key: historyRequestKey, items: [] })
        }
      })
    return () => controller.abort()
  }, [historyRequestKey, connection, historyNode, metric])

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLocaleLowerCase('vi')
    return snapshot.nodes.filter(
      (n) =>
        !q ||
        n.name.toLocaleLowerCase('vi').includes(q) ||
        n.id.toLocaleLowerCase('vi').includes(q),
    )
  }, [snapshot.nodes, search])

  // Gộp & khử trùng lặp cảnh báo theo từng node_id để không hiện trùng 1 node nhiều lần
  const uniqueAlerts = useMemo(() => {
    const byNode = new Map<
      string,
      { alert_id: string; node_id: string; plot_id: string | null; kinds: string[]; count: number }
    >()
    for (const a of snapshot.alerts ?? []) {
      const existing = byNode.get(a.node_id)
      if (!existing) {
        byNode.set(a.node_id, {
          alert_id: a.id,
          node_id: a.node_id,
          plot_id: a.plot_id,
          kinds: [a.kind],
          count: 1,
        })
      } else {
        existing.count += 1
        if (!existing.kinds.includes(a.kind)) existing.kinds.push(a.kind)
      }
    }
    return [...byNode.values()]
  }, [snapshot.alerts])

  const chartData = useMemo(() => {
    return [...historyItems]
      .filter((r) => !metric.startsWith('soil_') || !depth || String(r.depth_cm) === depth)
      .slice(0, 40)
      .reverse()
      .map((r) => ({
        time: new Date(r.observed_at).toLocaleTimeString('vi-VN', {
          hour: '2-digit',
          minute: '2-digit',
        }),
        value: Number(r.value.toFixed(2)),
        node: r.node_id,
      }))
  }, [historyItems, metric, depth])

  async function handleAcknowledge(alertId: string) {
    if (!connection) return
    setAlertFeedback('')
    try {
      await createFieldRepository(connection).acknowledgeAlert(new AbortController().signal, alertId)
      setAlertFeedback('Đã xác nhận cảnh báo trên máy chủ.')
    } catch (err) {
      setAlertFeedback(err instanceof Error ? err.message : 'Không xác nhận được cảnh báo.')
    }
  }

  async function handleTriggerDemo(
    scenario: 'NORMAL' | 'DROUGHT_GRADIENT' | 'LOW_SOIL_MOISTURE' | 'HIGH_AIR_TEMPERATURE' | 'SENSOR_OFFLINE',
  ) {
    if (!connection) return
    setDemoBusy(true)
    setDemoFeedback('')
    try {
      const res = await createFieldRepository(connection).triggerDemoScenario(
        new AbortController().signal,
        scenario,
      )
      setDemoFeedback(`Đã chạy kịch bản ${res.scenario} (${res.updated_nodes} trạm).`)
    } catch (err) {
      setDemoFeedback(err instanceof Error ? err.message : 'Không kích hoạt được kịch bản demo.')
    } finally {
      setDemoBusy(false)
    }
  }

  function handleSaveThresholds(event: FormEvent) {
    event.preventDefault()
    if (
      metrics.some(
        (m) =>
          !Number.isFinite(draft[m].min) ||
          !Number.isFinite(draft[m].max) ||
          draft[m].min >= draft[m].max,
      )
    ) {
      setSettingsMsg('Ngưỡng không hợp lệ: giá trị thấp phải nhỏ hơn giá trị cao.')
      return
    }
    setThresholds(structuredClone(draft))
    setSettingsMsg('Đã áp dụng ngưỡng màu trực tiếp lên bản đồ.')
  }

  function handleResetThresholds() {
    const defaults = structuredClone(DEFAULT_THRESHOLDS)
    setDraft(defaults)
    setThresholds(defaults)
    setSettingsMsg('Đã khôi phục ngưỡng màu mặc định.')
  }

  if (!open) return null

  const cfg = metricConfig[metric]

  return (
    <div className="paw-drawer-layer" role="dialog" aria-modal="false" aria-label="Bảng công cụ PAW">
      <div className="paw-drawer-panel">
        <div className="paw-drawer-header">
          <div>
            <strong>{snapshot.farm.name}</strong>
            <small>Cập nhật: {new Date(snapshot.reference_time).toLocaleString('vi-VN')}</small>
          </div>
          <button className="paw-close-btn" onClick={onClose} aria-label="Đóng bảng">
            <X size={18} />
          </button>
        </div>

        <div className="paw-drawer-tabs is-five" role="tablist">
          <button
            role="tab"
            aria-selected={tab === 'nodes'}
            className={tab === 'nodes' ? 'active' : ''}
            onClick={() => onTabChange('nodes')}
          >
            <Radio size={14} /> Trạm
          </button>
          <button
            role="tab"
            aria-selected={tab === 'history'}
            className={tab === 'history' ? 'active' : ''}
            onClick={() => onTabChange('history')}
          >
            <ChartNoAxesCombined size={14} /> Lịch sử
          </button>
          <button
            role="tab"
            aria-selected={tab === 'alerts'}
            className={tab === 'alerts' ? 'active' : ''}
            onClick={() => onTabChange('alerts')}
          >
            <Bell size={14} /> C.báo ({uniqueAlerts.length})
          </button>
          <button
            role="tab"
            aria-selected={tab === 'kriging'}
            className={tab === 'kriging' ? 'active' : ''}
            onClick={() => onTabChange('kriging')}
          >
            <Cpu size={14} /> Kriging
          </button>
          <button
            role="tab"
            aria-selected={tab === 'settings'}
            className={tab === 'settings' ? 'active' : ''}
            onClick={() => onTabChange('settings')}
          >
            <Settings2 size={14} /> Cài đặt
          </button>
        </div>

        <div className="paw-drawer-body">
          {tab === 'nodes' && (
            <div className="paw-drawer-stack">
              <div className="paw-search-box">
                <Search size={15} />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Tìm tên hoặc mã trạm cảm biến…"
                />
              </div>

              <div className="paw-kind-legend">
                <span>
                  <i className="paw-dot is-soil" /> Cột Độ ẩm đất
                </span>
                <span>
                  <i className="paw-dot is-air" /> Cột Không khí
                </span>
              </div>

              <div className="paw-drawer-list">
                {filteredNodes.map((node) => {
                  const kind = getNodeKind(node.id, snapshot)
                  const latestMetric = snapshot.latest.find(
                    (r) => r.node_id === node.id && r.metric === metric,
                  )
                  const anyReading = snapshot.latest.find((r) => r.node_id === node.id)
                  const display = latestMetric ?? anyReading
                  return (
                    <button
                      key={node.id}
                      className="paw-drawer-row"
                      onClick={() => {
                        onSelectNode(node.id)
                        onClose()
                      }}
                    >
                      <div>
                        <span className="paw-row-title">
                          <i className={`paw-dot ${kind === 'air' ? 'is-air' : 'is-soil'}`} />
                          {node.name}
                        </span>
                        <small>
                          {node.id} · {statusBadgeLabel(node.connectivity)}
                        </small>
                      </div>
                      <strong className="paw-row-value">
                        {display ? `${display.value} ${display.unit}` : '--'}
                      </strong>
                    </button>
                  )
                })}
                {filteredNodes.length === 0 && (
                  <p className="paw-empty-note">Không tìm thấy trạm phù hợp.</p>
                )}
              </div>

              <p className="paw-drawer-footnote">
                Tổng {points.features.length} điểm GPS lịch sử đã đồng bộ cho chỉ số {cfg.label}.
              </p>
            </div>
          )}

          {tab === 'history' && (
            <div className="paw-drawer-stack">
              <label className="paw-drawer-field">
                Lọc theo trạm ({cfg.fullLabel})
                <select value={historyNode} onChange={(e) => setHistoryNode(e.target.value)}>
                  <option value="">Tất cả các trạm</option>
                  {snapshot.nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </label>

              {connection && (
                <div className="paw-settings-actions">
                  <a
                    className="paw-btn-secondary"
                    href={createFieldRepository(connection).exportUrl({
                      format: 'csv',
                      nodeId: historyNode || undefined,
                      metric,
                    })}
                    download
                  >
                    <Download size={14} /> Xuất CSV
                  </a>
                  <a
                    className="paw-btn-secondary"
                    href={createFieldRepository(connection).exportUrl({
                      format: 'geojson',
                      nodeId: historyNode || undefined,
                      metric,
                    })}
                    download
                  >
                    <Download size={14} /> Xuất GeoJSON
                  </a>
                </div>
              )}

              {historyLoading ? (
                <p className="paw-empty-note">Đang tải lịch sử số đo…</p>
              ) : historyItems.length === 0 ? (
                <p className="paw-empty-note">Chưa có bản ghi lịch sử phù hợp bộ lọc.</p>
              ) : (
                <>
                  {chartData.length >= 2 && (
                    <div className="paw-chart-box" aria-label="Biểu đồ xu hướng số đo">
                      <div className="paw-chart-head">
                        <strong>Xu hướng {cfg.label} ({cfg.unit})</strong>
                        <small>
                          Ngưỡng: {thresholds[metric].min} – {thresholds[metric].max}
                        </small>
                      </div>
                      <div style={{ width: '100%', height: 170 }}>
                        <ResponsiveContainer width="100%" height="100%">
                          <LineChart data={chartData} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                            <XAxis dataKey="time" tick={{ fontSize: 10 }} />
                            <YAxis tick={{ fontSize: 10 }} domain={['auto', 'auto']} />
                            <Tooltip />
                            <ReferenceLine
                              y={thresholds[metric].min}
                              stroke="#f59e0b"
                              strokeDasharray="4 4"
                            />
                            <ReferenceLine
                              y={thresholds[metric].max}
                              stroke="#ef4444"
                              strokeDasharray="4 4"
                            />
                            <Line
                              type="monotone"
                              dataKey="value"
                              name={cfg.label}
                              stroke="#059669"
                              strokeWidth={2}
                              dot={{ r: 2.5 }}
                            />
                          </LineChart>
                        </ResponsiveContainer>
                      </div>
                    </div>
                  )}
                  <div className="paw-drawer-list">
                    {historyItems.map((r) => (
                      <div key={r.id} className="paw-history-row">
                        <div>
                          <strong>{r.node_id}</strong>
                          <small>{displayReading(r)}</small>
                        </div>
                        <span className={`paw-status-pill status-${r.status ?? r.quality}`}>
                          {r.value} {r.unit}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {tab === 'alerts' && (
            <div className="paw-drawer-stack">
              {alertFeedback && (
                <p className="paw-settings-msg" role="status">
                  {alertFeedback}
                </p>
              )}
              {uniqueAlerts.length === 0 ? (
                <p className="paw-empty-note">
                  Không có cảnh báo nào đang mở theo ngưỡng hiện tại của khu quan trắc.
                </p>
              ) : (
                <div className="paw-drawer-list">
                  {uniqueAlerts.map((a) => (
                    <div key={a.node_id} className="paw-drawer-row is-alert">
                      <button
                        type="button"
                        className="paw-alert-select-btn"
                        onClick={() => {
                          onSelectNode(a.node_id)
                          onClose()
                        }}
                      >
                        <span className="paw-row-title">{a.node_id}</span>
                        <small>
                          {a.kinds.map((k) => statusBadgeLabel(k)).join(' · ')}
                          {a.plot_id ? ` · Ô ${a.plot_id}` : ''}
                        </small>
                      </button>
                      <button
                        type="button"
                        className="paw-ack-btn"
                        onClick={() => void handleAcknowledge(a.alert_id)}
                        title="Xác nhận đã xử lý cảnh báo"
                      >
                        <CheckCircle2 size={14} /> Xác nhận
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'kriging' && (
            <div className="paw-drawer-stack">
              <div className="paw-info-box">
                <h4>Ordinary Kriging (LOOCV RMSE)</h4>
                <p>
                  Hệ thống tự động đánh giá 3 mô hình variogram bằng Leave-One-Out Cross-Validation
                  và chọn duy nhất mô hình có sai số RMSE thấp nhất cho toàn khu đất.
                </p>
                {meta ? (
                  <>
                    <div className="paw-kv-list">
                      <div>
                        <span>Chỉ số đang nội suy</span>
                        <strong>{cfg.fullLabel}</strong>
                      </div>
                      <div>
                        <span>Mô hình tối ưu</span>
                        <strong>{krigingModelLabel(meta.model)}</strong>
                      </div>
                      <div>
                        <span>RMSE nhỏ nhất</span>
                        <strong>{meta.best_rmse !== null ? meta.best_rmse : '--'}</strong>
                      </div>
                      <div>
                        <span>Số trạm hợp lệ</span>
                        <strong>{meta.sample_count}</strong>
                      </div>
                      <div>
                        <span>Thang màu GIS</span>
                        <strong>
                          {meta.scale_min} – {meta.scale_max} {meta.unit}
                        </strong>
                      </div>
                    </div>

                    {Object.keys(meta.rmses).length > 0 && (
                      <div className="paw-rmse-table">
                        <small>So sánh RMSE 3 mô hình variogram</small>
                        {(['spherical', 'exponential', 'gaussian'] as const).map((m) => (
                          <div
                            key={m}
                            className={`paw-rmse-row ${meta.model === m ? 'is-best' : ''}`}
                          >
                            <span>{krigingModelLabel(m)}</span>
                            <strong>
                              {meta.rmses[m] !== null && meta.rmses[m] !== undefined
                                ? meta.rmses[m]
                                : 'N/A'}
                            </strong>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="paw-empty-note">Chưa có dữ liệu nội suy cho chỉ số hiện tại.</p>
                )}
              </div>

              <div className="paw-settings-actions">
                <button
                  type="button"
                  className="paw-btn-primary"
                  onClick={() => openPrintableReport({ snapshot, metric, depth, meta })}
                >
                  <Printer size={14} /> Xuất báo cáo in (HTML/PDF)
                </button>
              </div>

              {connection && (
                <div className="paw-info-box">
                  <h4>Bảng điều khiển Demo nhanh</h4>
                  <p>
                    Kích hoạt nhanh kịch bản dữ liệu trực tiếp trên 9–11 trạm để kiểm tra Kriging & cảnh báo.
                  </p>
                  <div className="paw-demo-grid">
                    {(
                      [
                        ['NORMAL', 'Bình thường'],
                        ['DROUGHT_GRADIENT', 'Khô hạn dốc'],
                        ['LOW_SOIL_MOISTURE', 'Ẩm đất thấp'],
                        ['HIGH_AIR_TEMPERATURE', 'Nhiệt cao'],
                        ['SENSOR_OFFLINE', 'Mất kết nối'],
                      ] as const
                    ).map(([code, label]) => (
                      <button
                        key={code}
                        type="button"
                        className="paw-btn-secondary"
                        disabled={demoBusy}
                        onClick={() => void handleTriggerDemo(code)}
                      >
                        <Play size={12} /> {label}
                      </button>
                    ))}
                  </div>
                  {demoFeedback && (
                    <p className="paw-settings-msg" role="status">
                      {demoFeedback}
                    </p>
                  )}
                </div>
              )}

              {imagery && (
                <div className="paw-info-box">
                  <h4>Bản đồ nền offline</h4>
                  <div className="paw-kv-list">
                    <div>
                      <span>Bộ ảnh</span>
                      <strong>{imagery.id}</strong>
                    </div>
                    <div>
                      <span>Định dạng</span>
                      <strong>{(imagery.format ?? 'jpg').toUpperCase()}</strong>
                    </div>
                    <div>
                      <span>Mức zoom</span>
                      <strong>
                        {imagery.minzoom} – {Math.min(imagery.maxzoom, 19)}
                      </strong>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'settings' && (
            <form className="paw-drawer-stack" onSubmit={handleSaveThresholds}>
              <div className="paw-info-box">
                <h4>Ngưỡng màu minh họa</h4>
                <p>
                  Điều chỉnh khoảng hiển thị thang màu GIS trên bản đồ nội suy Kriging. Thay đổi áp
                  dụng ngay lập tức mà không tải lại bản đồ.
                </p>

                <div className="paw-threshold-list">
                  {metrics.map((m) => {
                    const mCfg = metricConfig[m]
                    return (
                      <div key={m} className="paw-threshold-item">
                        <span className="paw-threshold-title">
                          {mCfg.fullLabel} ({mCfg.unit})
                        </span>
                        <div className="paw-threshold-inputs">
                          <label>
                            <small>Thấp</small>
                            <input
                              type="number"
                              step={mCfg.step}
                              value={draft[m].min}
                              onChange={(e) =>
                                setDraft((old) => ({
                                  ...old,
                                  [m]: { ...old[m], min: Number(e.target.value) },
                                }))
                              }
                            />
                          </label>
                          <label>
                            <small>Cao</small>
                            <input
                              type="number"
                              step={mCfg.step}
                              value={draft[m].max}
                              onChange={(e) =>
                                setDraft((old) => ({
                                  ...old,
                                  [m]: { ...old[m], max: Number(e.target.value) },
                                }))
                              }
                            />
                          </label>
                        </div>
                      </div>
                    )
                  })}
                </div>

                <div className="paw-settings-actions">
                  <button type="submit" className="paw-btn-primary">
                    <Save size={14} /> Áp dụng
                  </button>
                  <button
                    type="button"
                    className="paw-btn-secondary"
                    onClick={handleResetThresholds}
                  >
                    <RotateCcw size={14} /> Mặc định
                  </button>
                </div>

                {settingsMsg && (
                  <p className="paw-settings-msg" role="status">
                    {settingsMsg}
                  </p>
                )}
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
