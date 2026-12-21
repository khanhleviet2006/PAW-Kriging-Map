import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { AppRoutes } from '../src/app/AppRoutes'

describe('Routing toàn màn hình bản đồ PAW', () => {
  it.each(['/', '/map', '/field-map', '/settings'])(
    'đường dẫn %s mở giao diện chỉ toàn bản đồ không bị chiếm bởi AppShell',
    async (path) => {
      render(
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>,
      )
      expect(
        await screen.findByRole(
          'main',
          { name: 'Bản đồ quan trắc toàn màn hình PAW' },
          { timeout: 5000 },
        ),
      ).toBeInTheDocument()
      expect(screen.queryByRole('navigation', { name: 'Điều hướng chính' })).not.toBeInTheDocument()
    },
  )
})
