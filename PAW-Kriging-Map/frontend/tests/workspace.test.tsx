import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PreferencesProvider } from '../src/app/PreferencesProvider'
import { FieldMapPage } from '../src/pages/FieldMapPage'
import { imagery, points, reading, snapshot } from './fixtures/field'
import type { InterpolationMeta, PlotClickResult, Snapshot } from '../src/features/field-map/types'

const snapshotWithNodes: Snapshot = {
  ...snapshot,
  nodes: [
    {
      id: 'COT-01',
      name: 'Cột đo 01',
      connectivity: 'online',
      placement_state: 'confirmed',
      last_seen_at: reading.observed_at,
      deployment: { id: 'placement-1', plot_id: 'A' },
      position: { latitude: 11, longitude: 108, accuracy_m: 2.5, observed_at: reading.observed_at },
    },
  ],
}

const mockMeta: InterpolationMeta = {
  metric: 'soil_moisture',
  unit: '%',
  depth_cm: 20,
  bounds: { south: 10, west: 107, north: 12, east: 109 },
  scale_min: 40,
  scale_max: 70,
  sample_count: 8,
  model: 'spherical',
  best_rmse: 2.15,
  rmses: { spherical: 2.15, exponential: 2.4, gaussian: 2.8 },
  engine: 'pykrige',
  reference_time: reading.observed_at,
}

const mockPlotResult: PlotClickResult = {
  lat: 11,
  lng: 108,
  in_field: true,
  metric: 'soil_moisture',
  unit: '%',
  depth_cm: 20,
  value: 54.2,
  point_status: 'normal',
  kriging_model: 'spherical',
  rmse: 2.15,
  rmses: { spherical: 2.15, exponential: 2.4, gaussian: 2.8 },
  sample_count: 8,
  scale_min: 40,
  scale_max: 70,
  plot: {
    id: 'A',
    name: 'Ô đất 01',
    area_m2: 18500,
    area_ha: 1.85,
    bounds: { south: 10, west: 107, north: 12, east: 109 },
    node_count: 1,
    valid_count: 1,
    avg: 54.2,
    min: 54.2,
    max: 54.2,
    status: 'normal',
    warning_count: 0,
    alert_count: 0,
    nodes: [],
  },
}

const state = vi.hoisted(() => ({
  image: null as unknown,
  failures: 0,
  onState: undefined as undefined | ((message: string) => void),
  apply: undefined as undefined | ((value: Snapshot) => void),
}))

vi.mock('../src/features/field-map/repository', () => ({
  ViewerAuthRequiredError: class ViewerAuthRequiredError extends Error {},
  saveLanAuth: () => {},
  clearLanAuth: () => {},
  bootstrapViewer: async () => {
    if (state.failures-- > 0) throw new Error('Máy chủ tạm ngừng')
    return { baseUrl: location.origin, farmId: 'farm' }
  },
  waitForRetry: async () => new Promise<void>((resolve) => setTimeout(resolve, 30)),
  createFieldRepository: () => ({
    snapshot: async () => snapshotWithNodes,
    imagery: async () => state.image,
    history: async (_signal: AbortSignal, apply: (value: unknown) => void) => apply(points),
    interpolationMeta: async () => mockMeta,
    interpolationRaster: async () => ({
      blobUrl: 'blob:kriging-test',
      bounds: { south: 10, west: 107, north: 12, east: 109 },
      model: 'spherical',
      rmse: 2.15,
    }),
    interpolationValue: async () => mockPlotResult,
    measurements: async () => ({ items: [reading], next_cursor: null }),
    exportUrl: ({ format }: { format: string }) => `/v1/farms/farm/measurements/export?format=${format}`,
    subscribe: async (
      _signal: AbortSignal,
      apply: (value: Snapshot) => void,
      onState: (message: string) => void,
    ) => {
      state.onState = onState
      state.apply = apply
      onState('Đang nhận cập nhật trong mạng PAW')
      await new Promise<void>((resolve) =>
        _signal.addEventListener('abort', () => resolve(), { once: true }),
      )
    },
  }),
}))

vi.mock('../src/features/field-map/FieldMap', () => ({
  FieldMap: (props: {
    points: typeof points
    metric: string
    depth: string
    krigingEnabled: boolean
    opacity: number
    selectedNodeId?: string
    onClickPlot?: (lat: number, lng: number, plotId: string) => void
  }) => (
    <div
      data-testid="maplibre"
      data-points={JSON.stringify(props.points)}
      data-metric={props.metric}
      data-depth={props.depth}
      data-kriging={props.krigingEnabled}
      data-opacity={props.opacity}
      data-selected-node={props.selectedNodeId ?? ''}
    >
      <button type="button" onClick={() => props.onClickPlot?.(11, 108, 'A')}>
        Bấm ô đất A
      </button>
    </div>
  ),
}))

beforeEach(() => {
  state.failures = 0
  state.onState = undefined
  state.image = null
  state.apply = undefined
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})

function renderPage() {
  return render(
    <MemoryRouter>
      <PreferencesProvider>
        <FieldMapPage />
      </PreferencesProvider>
    </MemoryRouter>,
  )
}

async function connect() {
  const user = userEvent.setup()
  renderPage()
  await screen.findByText('Offline · Đang cập nhật')
  return user
}

describe('Màn hình bản đồ người dùng thống nhất', () => {
  it('tự thử lại khi backend chưa sẵn sàng, không cần thao tác', async () => {
    state.failures = 1
    state.image = imagery
    renderPage()
    expect(await screen.findByText('Máy chủ tạm ngừng')).toBeInTheDocument()
    await screen.findByTestId('maplibre')
    await screen.findByText('Offline · Đang cập nhật')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('mất kết nối giữ bản đồ và điểm cũ, phục hồi không remount', async () => {
    state.image = imagery
    await connect()
    const map = await screen.findByTestId('maplibre')
    const before = map.getAttribute('data-points')
    await act(async () =>
      state.onState?.('Mất luồng cập nhật — dữ liệu có thể đã cũ. Đang kết nối lại…'),
    )
    expect(screen.getByTestId('maplibre')).toBe(map)
    expect(map.getAttribute('data-points')).toBe(before)
    await act(async () => state.onState?.('Đang nhận cập nhật trong mạng PAW'))
    expect(screen.getByTestId('maplibre')).toBe(map)
  })

  it('thiếu ảnh hiện thông báo chính xác, không dựng nền hoặc engine thay thế', async () => {
    await connect()
    expect(await screen.findByText('Chưa cài đặt dữ liệu ảnh vệ tinh khu vực')).toBeInTheDocument()
    expect(screen.queryByTestId('maplibre')).not.toBeInTheDocument()
    expect(screen.queryByText('Loại bản đồ')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Ảnh vệ tinh đã lưu')).not.toBeInTheDocument()
  })

  it('cho chọn chỉ số, độ sâu, bật tắt Kriging và gọi API nội suy backend khi bấm ô đất', async () => {
    state.image = imagery
    const user = await connect()
    const map = await screen.findByTestId('maplibre')
    expect(map).toHaveAttribute('data-metric', 'soil_moisture')
    expect(map).toHaveAttribute('data-kriging', 'true')

    await user.click(screen.getByRole('button', { name: 'Tùy chỉnh lớp phủ' }))
    expect(screen.getByLabelText('Độ sâu đầu dò (cm)')).toHaveValue('20')
    await user.selectOptions(screen.getByLabelText('Độ sâu đầu dò (cm)'), '40')
    expect(map).toHaveAttribute('data-depth', '40')

    await user.click(screen.getByRole('button', { name: 'Đang bật nội suy Kriging' }))
    expect(map).toHaveAttribute('data-kriging', 'false')

    await user.click(screen.getByRole('button', { name: 'Bấm ô đất A' }))
    expect((await screen.findAllByText(/54\.2/)).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Ô đất 01')).toBeInTheDocument()
    expect(screen.queryByText(/Google|OpenStreetMap|Schematic/)).not.toBeInTheDocument()
  })

  it('dữ liệu mới thêm điểm nhưng không đổi tọa độ điểm lịch sử', async () => {
    state.image = imagery
    const user = await connect()
    await screen.findByTestId('maplibre')
    await user.click(screen.getByRole('button', { name: 'Nhiệt độ' }))
    await act(async () =>
      state.apply?.({
        ...snapshotWithNodes,
        cursor: 2,
        map_points: {
          ...points,
          features: [
            {
              ...points.features[0]!,
              id: 'reading-2',
              geometry: { type: 'Point', coordinates: [108.1, 11.1] },
              properties: { ...reading, id: 'reading-2' },
            },
          ],
        },
      }),
    )
    await waitFor(() => {
      const data = JSON.parse(screen.getByTestId('maplibre').getAttribute('data-points')!)
      expect(data.features).toHaveLength(2)
      expect(data.features[0].geometry.coordinates).toEqual([108, 11])
    })
  })

  it('tự mở bản đồ, chọn trạm trong ngăn kéo và không hiển thị thông tin truy cập', async () => {
    state.image = imagery
    const user = await connect()
    await screen.findByTestId('maplibre')
    await user.click(screen.getByRole('button', { name: /Trạm \(1\)/ }))
    await user.click(screen.getByRole('button', { name: /Cột đo 01/ }))
    expect(screen.getByTestId('maplibre')).toHaveAttribute('data-selected-node', 'COT-01')
    expect(screen.queryByText('Truy cập khu quan trắc')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Mã truy cập')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mở bản đồ' })).not.toBeInTheDocument()
  })
})
