import type { Metric } from '../../types/domain'
import { metricConfig } from '../environmental-layers/config'
import { krigingModelLabel, statusBadgeLabel } from './geo'
import type { InterpolationMeta, PlotClickResult, Snapshot } from './types'

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function openPrintableReport(params: {
  snapshot: Snapshot
  metric: Metric
  depth: string
  meta: InterpolationMeta | null
  plotResult?: PlotClickResult | null
}) {
  const { snapshot, metric, depth, meta, plotResult } = params
  const cfg = metricConfig[metric]
  const plot = plotResult?.plot
  const rmseRows = meta?.rmses
    ? Object.entries(meta.rmses)
        .map(
          ([k, v]) =>
            `<tr><td>${esc(krigingModelLabel(k))}${meta.model === k ? ' (Tối ưu)' : ''}</td><td>${v ?? 'N/A'}</td></tr>`,
        )
        .join('')
    : ''

  const nodeRows = (plot?.nodes ?? snapshot.nodes.map((n) => ({
    id: n.id,
    name: n.name,
    connectivity: n.connectivity,
    selected_value:
      snapshot.latest.find(
        (r) =>
          r.node_id === n.id &&
          r.metric === metric &&
          (!metric.startsWith('soil_') || !depth || String(r.depth_cm) === depth),
      )?.value ?? null,
    selected_unit: cfg.unit,
    selected_status:
      snapshot.latest.find((r) => r.node_id === n.id && r.metric === metric)?.status ?? null,
  })))
    .map(
      (n) =>
        `<tr><td>${esc(n.id)}</td><td>${esc(n.name)}</td><td>${esc(statusBadgeLabel(n.connectivity))}</td><td>${n.selected_value !== null ? `${n.selected_value} ${esc(n.selected_unit ?? cfg.unit)}` : '--'}</td><td>${esc(statusBadgeLabel(n.selected_status))}</td></tr>`,
    )
    .join('')

  const html = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<title>Báo cáo quan trắc PAW — ${esc(snapshot.farm.name)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; margin: 28px; line-height: 1.5; }
  h1 { font-size: 20px; margin: 0 0 4px; color: #065f46; }
  h2 { font-size: 15px; margin: 20px 0 8px; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; }
  .meta { color: #475569; font-size: 13px; margin-bottom: 16px; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 12px 0; }
  .box { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px; background: #f8fafc; }
  .box small { display: block; color: #64748b; font-size: 11px; }
  .box strong { font-size: 16px; color: #0f172a; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; }
  th { background: #f1f5f9; }
  @media print { body { margin: 12px; } }
</style>
</head>
<body>
  <h1>Báo cáo quan trắc & Nội suy Ordinary Kriging</h1>
  <div class="meta">
    Khu vực: <strong>${esc(snapshot.farm.name)}</strong> (${esc(snapshot.farm.id)}) ·
    Chỉ số: <strong>${esc(cfg.fullLabel)}${metric.startsWith('soil_') && depth ? ` (${esc(depth)} cm)` : ''}</strong> ·
    Thời điểm: <strong>${esc(new Date(meta?.reference_time ?? snapshot.reference_time).toLocaleString('vi-VN'))}</strong>
  </div>

  ${plot ? `
  <h2>Tổng hợp ô đất: ${esc(plot.name)}</h2>
  <div class="grid">
    <div class="box"><small>Diện tích</small><strong>${plot.area_m2.toLocaleString('vi-VN')} m²</strong></div>
    <div class="box"><small>Trung bình</small><strong>${plot.avg ?? '--'} ${esc(cfg.unit)}</strong></div>
    <div class="box"><small>Thấp nhất</small><strong>${plot.min ?? '--'} ${esc(cfg.unit)}</strong></div>
    <div class="box"><small>Cao nhất</small><strong>${plot.max ?? '--'} ${esc(cfg.unit)}</strong></div>
  </div>` : ''}

  <h2>Mô hình Ordinary Kriging (LOOCV)</h2>
  <div class="grid">
    <div class="box"><small>Mô hình thắng</small><strong>${esc(krigingModelLabel(meta?.model))}</strong></div>
    <div class="box"><small>RMSE nhỏ nhất</small><strong>${meta?.best_rmse ?? '--'}</strong></div>
    <div class="box"><small>Số trạm hợp lệ</small><strong>${meta?.sample_count ?? 0}</strong></div>
    <div class="box"><small>Thang màu GIS</small><strong>${meta?.scale_min ?? '--'} – ${meta?.scale_max ?? '--'} ${esc(cfg.unit)}</strong></div>
  </div>
  ${rmseRows ? `<table><thead><tr><th>Mô hình Variogram</th><th>LOOCV RMSE</th></tr></thead><tbody>${rmseRows}</tbody></table>` : ''}

  <h2>Danh sách trạm cảm biến</h2>
  <table>
    <thead><tr><th>Mã trạm</th><th>Tên trạm</th><th>Kết nối</th><th>Giá trị</th><th>Trạng thái</th></tr></thead>
    <tbody>${nodeRows}</tbody>
  </table>
</body>
</html>`

  const win = window.open('', '_blank', 'noopener,noreferrer')
  if (!win) return
  win.document.write(html)
  win.document.close()
  win.focus()
  win.print()
}
