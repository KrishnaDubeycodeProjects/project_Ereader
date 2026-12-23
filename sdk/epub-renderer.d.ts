export type ReaderBackend = 'blitz' | 'dom';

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
  scrollLeft?: number;
  documentHeight: number;
  title?: string;
  backend?: ReaderBackend;
  sanitizer?: string;
  warnings?: string[];
}

export interface PageSlice {
  page_index: number;
  start_y: number;
  end_y: number;
  startX?: number;
  endX?: number;
  rectCount?: number;
  hasContent?: boolean;
}

export interface TocEntry {
  level: number;
  text: string;
  id?: string;
  href?: string;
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

export interface SecurityReport {
  sandbox: string;
  allowScripts: boolean;
  csp: string;
  sanitizer: string;
  warnings: string[];
  blockedRequests: string[];
  activeBlobUrls: number;
}

export interface BackendInfo {
  backend: ReaderBackend;
  engine: string;
  wasmLoaded: boolean;
  wasmMemoryBytes?: number;
  sandbox?: string;
  allowScripts?: boolean;
  csp?: string;
  sanitizer?: string;
  rtlScrollType?: 'negative' | 'positive' | 'reverse';
  isEpubArchive?: boolean;
  fontCount?: number;
  activeBlobUrls?: number;
  warnings?: string[];
}

export interface ReaderState {
  metrics: EngineMetrics;
  toc: TocEntry[];
  pages: PageSlice[];
  selectedText: string;
  url: string;
}

export interface EpubReaderOptions {
  backend?: ReaderBackend;
  canvas?: HTMLCanvasElement | string;
  container?: HTMLElement | string;
  width?: number;
  height?: number;
  hidpiScale?: number;
  zoom?: number;
  paginated?: boolean;
  columnGap?: number;
  wasmInput?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module;
  assetFetcher?: (url: string) => Promise<Uint8Array>;
  onChange?: (state: ReaderState) => void;
  onExternalLink?: (href: string) => void;
}

export interface FontMeta {
  family?: string;
  weight?: string;
  style?: string;
  mime?: string;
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
  openEpub?(bytes: Uint8Array | ArrayBuffer): Promise<void>;
  registerFont(bytes: Uint8Array | ArrayBuffer, meta?: FontMeta): void;
  registerAsset(url: string, bytes: Uint8Array | ArrayBuffer, mime?: string): void;
  clearAssets(): void;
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
  getSecurityReport?(): SecurityReport;
  getBackendInfo(): BackendInfo;
  destroy(): void;
}

export function createEpubReader(options: EpubReaderOptions): Promise<EpubReader>;
