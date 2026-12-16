import type { BatonApi } from '../shared/contracts'

declare global {
  interface Window {
    baton: BatonApi
  }
}

export {}
