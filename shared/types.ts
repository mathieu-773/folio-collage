export type OrientationType = 'landscape' | 'portrait' | 'square';
export type DateSource = 'exif' | 'filename' | 'file';
export type Rotation90 = 0 | 90 | 180 | 270;
export type Unit = 'mm' | 'cm' | 'in' | 'px';
export type AspectPresetId =
  | 'free'
  | 'photo'
  | '4:3'
  | '3:4'
  | '3:2'
  | '2:3'
  | '1:1'
  | '16:9'
  | '9:16'
  | '5:4'
  | '4:5';

export interface CanvasConfig {
  id: string;
  name: string;
  widthMm: number;
  heightMm: number;
  dpi: number;
  backgroundColor: string;
  gutterMm: number;
  outerMarginMm: number;
  linkMargins: boolean;
}

export interface FrameImage {
  photoId: string;
  /** Pan offset as fraction of frame width/height (positive moves image right/down). */
  panX: number;
  panY: number;
  /** Relative zoom factor on top of Cover-Lock base scale (1.0 = exact cover at current angle). */
  zoom: number;
  rotation90: Rotation90;
  /** Fine free-angle rotation in degrees (-45..45). */
  fineRotationDeg: number;
  /** When true, clamps zoom & pan so 100% of frame area is covered (zero void corners). */
  coverLock: boolean;
  /** Mirror photo horizontally inside the frame (preview + export). */
  mirror?: boolean;
  /** Smart-crop reason (FaceFramed, SubjectBoxFramed, FallbackCentre…). */
  smartReason?: string;
  /** User cropped manually; smart crop must not override. */
  manualOverride?: boolean;
}

export interface Frame {
  id: string;
  /** Normalized coordinates (0..1 relative to canvas width/height). */
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
  cornerRadiusMm: number;
  aspectLock: AspectPresetId;
  /** Locked frames cannot be moved, resized, nudged or deleted. */
  locked?: boolean;
  /** Stable agent short ID (fN, page-scoped; never renumbered). */
  agentId?: string;
  image: FrameImage | null;
}

export interface CollageDocument {
  version: 1;
  title: string;
  canvas: CanvasConfig;
  frames: Frame[];
  activeTemplateId?: string | null;
  layoutSeed: number;
  ratioComboId?: string;
}

export interface PhotoItem {
  id: string;
  filename: string;
  relativePath: string;
  absolutePath: string;
  subfolder: string;
  width: number;
  height: number;
  aspectRatio: number;
  orientationType: OrientationType;
  captureDate: string; // ISO string
  dateSource: DateSource;
  rating: number; // 0..5
  format: string;
  colorSpace: string;
  hasEmbeddedProfile: boolean;
  fileSize: number;
  hash: string;
  missing?: boolean;
  /** Stable agent short ID (pN; never renumbered). */
  agentId?: string;
}

/** Per-page page-setup override, grouped so e.g. a cover can override
 * margins only while inheriting size/DPI/background. Null = inherit all. */
export interface PageSetupOverride {
  format?: Pick<CanvasConfig, 'id' | 'name' | 'widthMm' | 'heightMm'>;
  dpi?: number;
  backgroundColor?: string;
  spacing?: Pick<CanvasConfig, 'gutterMm' | 'outerMarginMm' | 'linkMargins'>;
}

export interface CollagePage {
  id: string;
  name: string;
  document: CollageDocument;
  /** Null/absent (legacy) = inherit project page setup. document.canvas
   * always holds the effective resolved setup. */
  pageSetupOverride?: PageSetupOverride | null;
  /** Locked pages reject edits (finished-page protection / done marker). */
  locked?: boolean;
  /** Stable agent short ID (pgN; never renumbered). */
  agentId?: string;
  /** Next frame agent number on this page (monotonic; deletions don't reuse). */
  agentFrameNext?: number;
}

export interface ProjectFile {
  version: 1;
  title: string;
  savedAt: string;
  projectDir?: string;
  sourceFolders: Array<{
    path: string;
    recursive: boolean;
  }>;
  document: CollageDocument;
  /** Project-wide page-setup default; pages inherit unless overridden. */
  pageSetup?: CanvasConfig;
  /** Multi-page projects; `document` mirrors the active page for old readers. */
  pages?: CollagePage[];
  activePageId?: string;
  photoRefs: Array<{
    id: string;
    filename: string;
    relativePath: string;
    absolutePath: string;
    subfolder: string;
    width: number;
    height: number;
    captureDate: string;
    dateSource: DateSource;
    rating: number;
    format: string;
    colorSpace: string;
    hasEmbeddedProfile: boolean;
    fileSize: number;
    hash: string;
    agentId?: string;
    smartDetections?: unknown;
  }>;
  /** Persisted agent short-ID counters/maps (stability across deletions). */
  agentIds?: AgentIdState;
}

export interface AgentIdState {
  nextPage?: number;
  nextPhoto?: number;
  byInternalId?: {
    pages?: Record<string, string>;
    frames?: Record<string, string>;
    photos?: Record<string, string>;
  };
}

export type ExportFormat = 'jpeg' | 'png' | 'tiff' | 'webp' | 'pdf';
export type ChromaSubsampling = '4:4:4' | '4:2:0';

export interface ExportOptions {
  format: ExportFormat;
  quality: number; // 70..100
  chromaSubsampling: ChromaSubsampling;
  dpi?: number;
  saveToPath?: string;
  filename?: string;
}

export interface AppSettings {
  showDpiWarnings: boolean;
  dpiWarnThreshold: number; // default 150
  dpiInfoThreshold: number; // default 200
  snapEnabled: boolean;
  snapThresholdPx: number; // default 7
  defaultCoverLock: boolean;
  units: Unit;
  theme: 'dark' | 'light';
  showRuleOfThirds: boolean;
  smartCropEnabled: boolean;
  /** Smart Compose hero weighting from star ratings (default on). */
  smartComposeUseStars: boolean;
  smartDebugOverlay: boolean;
  /** Allow external agents to mutate the live project via IPC (default off). */
  allowAgentEdits: boolean;
}

export type GroupByMode = 'month' | 'year-month' | 'folder' | 'none';
export type SortByMode =
  | 'rating-desc'
  | 'date-desc'
  | 'date-asc'
  | 'filename'
  | 'aspect';
export type UsageFilterMode = 'all' | 'unused' | 'used';

export interface MediaFilterState {
  search: string;
  groupBy: GroupByMode;
  sortBy: SortByMode;
  hideUsed: boolean;
  usageFilter: UsageFilterMode;
  orientation: 'all' | OrientationType;
  minRating: number;
  year: string; // 'all' or '2026'
  month: string; // 'all' or '1'..'12' (capture month, any year)
  aspect: string; // 'all' | '4:3' | '3:4' | '3:2' | '2:3' | '16:9' | '9:16' | '1:1' | 'other'
  dateFrom: string; // YYYY-MM-DD or ''
  dateTo: string; // YYYY-MM-DD or ''
}

export interface SnapGuide {
  axis: 'x' | 'y';
  /** Normalized coordinate (0..1) along the perpendicular axis. */
  position: number;
  /** Span in normalized coordinates for drawing the line cleanly. */
  start: number;
  end: number;
  kind: 'canvas-edge' | 'margin' | 'center' | 'frame-edge' | 'frame-center' | 'gutter' | 'equal-gap';
  label?: string;
}

export interface ComputedImageTransform {
  /** Normalized image width/height (pre-rotation) relative to canvas width/height. */
  displayWNorm: number;
  displayHNorm: number;
  /** Pixel/mm scale: mm per source image pixel. */
  mmPerPixel: number;
  /** Clamped pan offsets in normalized frame width/height units. */
  panX: number;
  panY: number;
  /** Effective zoom relative to cover scale at current rotation angle. */
  zoom: number;
  /** Minimum allowed zoom given coverLock. */
  minZoom: number;
  /** Total rotation angle in degrees (rotation90 + fineRotationDeg). */
  angleDeg: number;
  /** Effective print DPI at current crop/zoom. */
  effectiveDpi: number;
  /** Frame physical size in mm. */
  frameWidthMm: number;
  frameHeightMm: number;
  /** Whether rotated image fully covers all 4 frame corners. */
  coversFrame: boolean;
  /** Effective cover scale in mm per source pixel at this angle. */
  coverMmPerPixel: number;
  /** Clamped bounds in frame-relative pixel units for UI feedback. */
  maxPanX: number;
  maxPanY: number;
}

export interface TemplateSlot {
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex?: number;
  cornerRadiusMm?: number;
}

export interface LayoutTemplate {
  id: string;
  name: string;
  category: 'Classic' | 'Editorial' | 'Grid' | 'Overlap';
  frameCount: number;
  description: string;
  /** Build normalized frames with exact physical gutter and outer margin. */
  build: (canvas: CanvasConfig) => TemplateSlot[];
}

export interface RatioComboPreset {
  id: string;
  name: string;
  description: string;
  ratios: number[];
  labels: string[];
}
