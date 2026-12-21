import { SimulationBridge } from '../simulation/SimulationBridge'
import { SimulationPage } from '../pages/SimulationPage'
import { lazy, Suspense, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, Navigate, Route, Routes } from 'react-router-dom'
import { PreferencesProvider } from './PreferencesProvider'
import { AppShell } from '../components/layout/AppShell'
import { HistoryPage } from '../pages/HistoryPage'
import { AlertsPage } from '../pages/AlertsPage'
import { SettingsPage } from '../pages/SettingsPage'

const FieldMapPage = lazy(() =>
  import('../pages/FieldMapPage').then((m) => ({ default: m.FieldMapPage })),
)

export function AppRoutes() {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  return (
    <QueryClientProvider client={client}>
      <PreferencesProvider>
        <SimulationBridge />
        <Routes>
          {/* Chế độ chỉ toàn bản đồ (Full-screen Map UI) */}
          <Route index element={<Navigate to="/map" replace />} />
          <Route
            path="map"
            element={
              <Suspense fallback={<div className="paw-fullscreen-empty">Đang tải bản đồ…</div>}>
                <FieldMapPage />
              </Suspense>
            }
          />
          <Route path="field-map" element={<Navigate to="/map" replace />} />

          {/* Các trang quản trị/cấu hình phụ vẫn truy cập trực tiếp được */}
          <Route element={<AppShell />}>
            <Route path="history" element={<HistoryPage />} />
            <Route path="alerts" element={<AlertsPage />} />
            {import.meta.env.DEV && <Route path="dev/simulation" element={<SimulationPage />} />}
            {import.meta.env.DEV && <Route path="dev/settings" element={<SettingsPage />} />}
            <Route path="settings" element={<Navigate to="/map?panel=settings" replace />} />
            <Route
              path="*"
              element={
                <section className="surface empty-state">
                  <h1>Không tìm thấy trang</h1>
                  <Link className="button" to="/map">
                    Về bản đồ
                  </Link>
                </section>
              }
            />
          </Route>
        </Routes>
      </PreferencesProvider>
    </QueryClientProvider>
  )
}
