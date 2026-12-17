import { vi } from 'vitest'
import { createGraphServer } from './helpers/graphServer'

// The simulated Microsoft Graph with its requests recorded.
export const createGraphFixture = () => {
  const server = createGraphServer()
  return { ...server, fetch: vi.fn(server.fetch) }
}
