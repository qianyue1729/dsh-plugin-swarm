/**
 * Standalone entry mounted at `/api/dsh-swarm/preview` for fullscreen / direct browser preview.
 */
import { createRoot } from 'react-dom/client'
import { SwarmDashboard } from './SwarmDashboard.tsx'

const rootEl = document.getElementById('root')
if (rootEl) {
  createRoot(rootEl).render(<SwarmDashboard standalone />)
}
