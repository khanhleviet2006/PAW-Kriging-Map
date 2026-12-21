import {
  Activity,
  AlertTriangle,
  Crosshair,
  Droplets,
  Gauge,
  MapPin,
  Printer,
  Radio,
  Sparkles,
  Thermometer,
  Wind,
  X,
} from 'lucide-react'
import type { Metric } from '../../types/domain'
import { metricConfig } from '../environmental-layers/config'
import { formatDMS, getNodeKind, krigingModelLabel, statusBadgeLabel } from './geo'
import { openPrintableReport } from './report'
import type { InterpolationMeta, PlotClickResult, Snapshot, SnapshotNode } from './types'

type Props = {
  snapshot: Snapshot
  metric: Metric
  depth: string
  meta?: InterpolationMeta | null
  selectedNode: SnapshotNode | undefined
  plotResult: PlotClickResult | null
  plotLoading: boolean
  onClear: () => void
  onSelectNode: (nodeId: string) => void
}

export function SelectionCard({
  snapshot,
  metric,
  depth,
  meta = null,
  selectedNode,
  plotResult,
  plotLoading,
  onClear,
  onSelectNode,
}: Props) {
  if (!selectedNode && !plotResult && !plotLoading) return null

  const activeCfg = metricConfig[metric]

  if (selectedNode) {
    const kind = getNodeKind(selectedNode.id, snapshot)
    const readings = snapshot.latest.filter((r) => r.node_id === selectedNode.id)
    const nodeAlerts = (snapshot.alerts ?? []).filter((a) => a.node_id === selectedNode.id)

    return (
      <aside className="paw-selection-card" aria-label="Thông tin trạm cảm biến">
        <div className="paw-card-header">
          <div>
            <span className={`paw-kind-chip ${kind === 'air' ? 'is-air' : 'is-soil'}`}>
              <span className="paw-dot" />
              {kind === 'air' ? 'Cột Không khí' : 'Cột Độ ẩm đất'}
            </span>
            <h3>{selectedNode.name}</h3>
            <p className="paw-card-sub">
              Mã trạm: <code>{selectedNode.id}</code> · {statusBadgeLabel(selectedNode.connectivity)}
            </p>
          </div>
          <button className="paw-close-btn" onClick={onClear} aria-label="Hủy chọn trạm">
            <X size={16} />
          </button>
        </div>

        <div className="paw-card-section">
          <h4>
            <Gauge size={14} /> Thông số đo gần nhất
          </h4>
          {readings.length === 0 ? (
            <p className="paw-empty-note">Chưa có số đo hợp lệ cho trạm này.</p>
          ) : (
            <div className="paw-metric-rows">
              {readings.map((r) => {
                const cfg = metricConfig[r.metric]
                return (
                  <div className={`paw-metric-row status-${r.status ?? 'normal'}`} key={r.id}>
                    <span className="paw-metric-label">
                      {r.metric === 'air_temperature' ? (
                        <Thermometer size={14} />
                      ) : r.metric === 'air_humidity' ? (
                        <Wind size={14} />
                      ) : (
                        <Droplets size={14} />
                      )}
                      {cfg.label}
                      {r.depth_cm !== null ? ` (${r.depth_cm} cm)` : ''}
                    </span>
                    <strong>
                      {r.value.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} {r.unit}
                    </strong>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {selectedNode.position && (
          <div className="paw-card-section">
            <h4>
              <MapPin size={14} /> Tọa độ GPS
            </h4>
            <div className="paw-coord-grid">
              <div>
                <small>Kinh độ</small>
                <span>{formatDMS(selectedNode.position.longitude, false)}</span>
              </div>
              <div>
                <small>Vĩ độ</small>
                <span>{formatDMS(selectedNode.position.latitude, true)}</span>
              </div>
            </div>
          </div>
        )}

        {nodeAlerts.length > 0 && (
          <div className="paw-card-alert">
            <AlertTriangle size={14} />
            <span>{nodeAlerts.length} cảnh báo đang mở tại trạm này</span>
          </div>
        )}

        <button className="paw-clear-action" onClick={onClear}>
          <X size={14} /> Hủy chọn trạm
        </button>
      </aside>
    )
  }

  return (
    <aside className="paw-selection-card" aria-label="Thông tin điểm nội suy và ô đất">
      <div className="paw-card-header">
        <div>
          <span className="paw-kind-chip is-plot">
            <Crosshair size={12} /> Ô đất đang chọn
          </span>
          <h3>{plotResult?.plot?.name ?? 'Đang tính nội suy Kriging…'}</h3>
          {plotResult?.plot && (
            <p className="paw-card-sub">
              {plotResult.plot.area_m2.toLocaleString('vi-VN')} m² ({plotResult.plot.area_ha} ha) ·{' '}
              {plotResult.plot.node_count} trạm
            </p>
          )}
        </div>
        <button className="paw-close-btn" onClick={onClear} aria-label="Hủy chọn ô đất">
          <X size={16} />
        </button>
      </div>

      {plotLoading && !plotResult ? (
        <div className="paw-loading-box">Đang nội suy Ordinary Kriging tại điểm vừa bấm…</div>
      ) : (
        plotResult && (
          <>
            {/* PHẦN 1: GIÁ TRỊ NỘI SUY KRIGING TẠI ĐÚNG ĐIỂM VỪA BẤM */}
            <div className="paw-card-section paw-point-highlight">
              <div className="paw-section-row">
                <h4>
                  <Sparkles size={14} /> Nội suy tại điểm vừa bấm
                </h4>
                {plotResult.point_status && (
                  <span className={`paw-status-pill status-${plotResult.point_status}`}>
                    {statusBadgeLabel(plotResult.point_status)}
                  </span>
                )}
              </div>

              <div className="paw-point-value-box">
                <div>
                  <span className="paw-point-metric-name">
                    {activeCfg.fullLabel}
                    {metric.startsWith('soil_') && depth ? ` · ${depth} cm` : ''}
                  </span>
                  <div className="paw-point-big">
                    {plotResult.value !== null
                      ? `${plotResult.value.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} ${plotResult.unit}`
                      : 'Chưa đủ trạm đo'}
                  </div>
                  {plotResult.std_error !== null && plotResult.std_error !== undefined && (
                    <span className="paw-point-stderr">
                      Sai số nội suy (σ): ±{plotResult.std_error.toLocaleString('vi-VN', { maximumFractionDigits: 2 })} {plotResult.unit}
                    </span>
                  )}
                </div>
                {plotResult.kriging_model && (
                  <div className="paw-model-badge">
                    <small>Mô hình tối ưu</small>
                    <strong>{krigingModelLabel(plotResult.kriging_model)}</strong>
                    {plotResult.rmse !== null && <span>RMSE: {plotResult.rmse}</span>}
                  </div>
                )}
              </div>

              <div className="paw-coord-grid">
                <div>
                  <small>Kinh độ điểm bấm</small>
                  <span>{formatDMS(plotResult.lng, false)}</span>
                </div>
                <div>
                  <small>Vĩ độ điểm bấm</small>
                  <span>{formatDMS(plotResult.lat, true)}</span>
                </div>
              </div>
            </div>

            {/* PHẦN 2: THÔNG TIN TỔNG HỢP CỦA CẢ Ô ĐẤT */}
            {plotResult.plot && (
              <div className="paw-card-section">
                <div className="paw-section-row">
                  <h4>
                    <Activity size={14} /> Tổng hợp cả ô đất
                  </h4>
                  <span className={`paw-status-pill status-${plotResult.plot.status}`}>
                    {statusBadgeLabel(plotResult.plot.status)}
                  </span>
                </div>

                <div className="paw-stats-grid">
                  <div className="paw-stat-tile">
                    <small>Trung bình</small>
                    <strong>
                      {plotResult.plot.avg !== null
                        ? `${plotResult.plot.avg} ${plotResult.unit}`
                        : '--'}
                    </strong>
                  </div>
                  <div className="paw-stat-tile">
                    <small>Thấp nhất</small>
                    <strong>
                      {plotResult.plot.min !== null
                        ? `${plotResult.plot.min} ${plotResult.unit}`
                        : '--'}
                    </strong>
                  </div>
                  <div className="paw-stat-tile">
                    <small>Cao nhất</small>
                    <strong>
                      {plotResult.plot.max !== null
                        ? `${plotResult.plot.max} ${plotResult.unit}`
                        : '--'}
                    </strong>
                  </div>
                </div>

                {plotResult.plot.alert_count > 0 && (
                  <div className="paw-card-alert">
                    <AlertTriangle size={14} />
                    <span>{plotResult.plot.alert_count} cảnh báo hiện hành trong ô đất</span>
                  </div>
                )}

                <div className="paw-plot-nodes">
                  <small className="paw-mini-heading">
                    <Radio size={12} /> Các trạm trong ô ({plotResult.plot.nodes.length})
                  </small>
                  <div className="paw-plot-node-list">
                    {plotResult.plot.nodes.map((node) => (
                      <button
                        key={node.id}
                        className="paw-plot-node-btn"
                        onClick={() => onSelectNode(node.id)}
                      >
                        <span className="paw-node-left">
                          <span
                            className={`paw-dot ${node.node_kind === 'air' ? 'is-air' : 'is-soil'}`}
                          />
                          <span>{node.name}</span>
                        </span>
                        <strong>
                          {node.selected_value !== null
                            ? `${node.selected_value} ${node.selected_unit ?? ''}`
                            : node.node_kind === 'air'
                              ? 'Không khí'
                              : '--'}
                        </strong>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </>
        )
      )}

      <div className="paw-card-footer-actions">
        {plotResult?.plot && (
          <button
            type="button"
            className="paw-btn-secondary"
            onClick={() => openPrintableReport({ snapshot, metric, depth, meta, plotResult })}
          >
            <Printer size={14} /> In báo cáo ô
          </button>
        )}
        <button className="paw-clear-action" onClick={onClear}>
          <X size={14} /> Hủy chọn
        </button>
      </div>
    </aside>
  )
}
