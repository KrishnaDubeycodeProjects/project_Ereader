export interface EngineMetrics {
  pageWidth: number;
  pageHeight: number;
  renderWidth: number;
  renderHeight: number;
  scale: number;
  zoom: number;
  paginated: boolean;
  currentPage: number;
  pageCount: number;
  scrollY: number;
  documentHeight: number;
  title?: string;
}

export interface PageSlice {
  page_index: number;
  start_y: number;
  end_y: number;
}

export interface TocEntry {
  level: number;
  text: string;
  id?: string;
  y: number;
  pageIndex: number;
}

export interface HitInfo {
  hit: boolean;
  nodeId?: number;
  tag?: string;
  id?: string;
  href?: string;
  cursor: string;
}

export interface ClickResult {
  action: 'none' | 'fragment' | 'navigate';
  href?: string;
  targetPage?: number;
  targetY?: number;
}

export interface ReaderState {
  metrics: EngineMetrics;
  toc: TocEntry[];
  pages: PageSlice[];
  selectedText: string;
  url: string;
}

export interface EpubReaderOptions {
  canvas: HTMLCanvasElement | string;
  width?: number;
  height?: number;
  hidpiScale?: number;
  zoom?: number;
  paginated?: boolean;
  wasmInput?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module;
  assetFetcher?: (url: string) => Promise<Uint8Array>;
  onChange?: (state: ReaderState) => void;
  onExternalLink?: (href: string) => void;
}

export function ensureWasmReady(
  wasmInput?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module,
): Promise<unknown>;

export class EpubReader {
  constructor(options: EpubReaderOptions);
  loadUrl(url: string): Promise<void>;
  loadSource(
    content: string,
    opts?: { baseUrl?: string; isXhtml?: boolean; fetchPending?: boolean },
  ): Promise<void>;
  registerFont(bytes: Uint8Array | ArrayBuffer): void;
  registerAsset(url: string, bytes: Uint8Array | ArrayBuffer): void;
  render(): void;
  setViewport(width: number, height: number, hidpiScale?: number, zoom?: number): void;
  setZoom(zoom: number): void;
  setPaginated(paginated: boolean): void;
  goToPage(pageIndex: number): number;
  nextPage(): number;
  prevPage(): number;
  scrollBy(dy: number): number;
  getMetrics(): EngineMetrics;
  getPages(): PageSlice[];
  getToc(): TocEntry[];
  getSelectedText(): string;
  clearSelection(): void;
  hitTest(cssX: number, cssY: number): HitInfo;
  clickAt(cssX: number, cssY: number): Promise<ClickResult>;
  destroy(): void;
}

export function createEpubReader(options: EpubReaderOptions): Promise<EpubReader>;
