import React, { createContext, useContext, type ReactNode } from 'react';
import type { Backend } from '../../../shared';

const BackendContext = createContext<Backend | null>(null);

/** Hands the screens their `Backend`: the bridge on a site, the stand-in in tests and the gallery. */
export const BackendProvider = ({ backend, children }: { backend: Backend; children: ReactNode }) => (
  <BackendContext.Provider value={backend}>{children}</BackendContext.Provider>
);

/** The `Backend` the nearest `BackendProvider` gives. */
export function useBackend(): Backend {
  const backend = useContext(BackendContext);
  if (backend === null) throw new Error('useBackend needs a BackendProvider above it.');
  return backend;
}
