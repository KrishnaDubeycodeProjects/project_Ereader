/**
 * Drop-in factory to initialize the active E-Publication reader backend.
 * Mode 2 (`'exact'`, default) is the primary pre-paginated vector PDF.js reader.
 * (`'dom'` remains available only when explicitly requested for shared-core API access.)
 */
export async function createEpubReader(options) {
  if (options && options.backend === 'dom') {
    const { DomEpubReader, ensureDomWasmReady } = await import('./backends/dom-backend.js');
    await ensureDomWasmReady(options.wasmInput);
    return new DomEpubReader(options);
  }
  const { ExactEpubReader } = await import('./backends/exact-backend.js');
  const reader = new ExactEpubReader(options);
  await reader.init();
  return reader;
}
