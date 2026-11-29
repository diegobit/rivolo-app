// Resolves a module export when called, not when bound. The LEGACY workspace
// wires factories to the existing module exports this way, so a module
// replaced in a test or partially loaded through an import cycle still works.
export const lazy = <F extends (...args: never[]) => unknown>(resolve: () => F): F =>
  ((...args: Parameters<F>) => resolve()(...args)) as F
