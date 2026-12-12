// 图片附件前端共享层：本机/远端/桌面三端共用。
// - 浏览器侧选图（input type=file）+ canvas 归一化为 PNG/JPEG，最长边与文件大小遵守合同上限；
// - 预览/历史缩略图只存 ImageAttachment 元数据 + 内存 dataURL，绝不把 base64 写进草稿或 pending；
// - 获取已提交附件内容统一走 fetcher（本机 BotHost.call、远端 api.call），按 fetcher 共享内存缓存。
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { ImageAttachment, ImageAttachmentData } from '../../host-core/index.js';
import { useText } from './ui';
import {
  hasOpenFloatingPopover,
  isEventInsideFloatingUi,
  useTopLayerClose,
} from './components/ui/Overlay';
import './image-attachments.css';

export type { ImageAttachment, ImageAttachmentData };
export { IMAGE_MAX_COUNT, IMAGE_MAX_TOTAL_BYTES } from './composerFlowControl';

/** 与合同一致的本地归一化上限；上传前再按服务端校验。 */
export const IMAGE_MAX_EDGE = 16384;
export const IMAGE_MAX_BYTES = 16 * 1024 * 1024;
/** 上传文件名上限（UTF-8 字节），与 native 统一。 */
export const IMAGE_NAME_MAX_BYTES = 256;
const JPEG_QUALITY_STEPS = [0.85, 0.72, 0.58, 0.45, 0.34];
const MAX_SCALE_PASSES = 3;
// canvas 解码软像素预算：超大图自动缩放到预算内（内存保护，不对可缩放来源报错）。
const IMAGE_MAX_PIXELS = 32 * 1024 * 1024;
const MAX_CACHED_IMAGES_PER_FETCHER = 120;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.5, 2, 3] as const;
const DEFAULT_ZOOM_INDEX = 2;

type ImageMime = ImageAttachment['mimeType'];
type TranslateFn = (zh: string, en: string) => string;

function defaultImageText(zh: string, en: string): string {
  const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : '';
  const lang = docLang || (typeof navigator !== 'undefined' ? navigator.language : '');
  return lang.toLowerCase().startsWith('en') ? en : zh;
}

/** 原生选图返回的单张图片（与 web/src/native BotHostImage 同形；这里避免反向依赖 native 入口）。 */
export interface PickedImageSource {
  name: string;
  mimeType: ImageMime;
  /** 纯 base64（无 data: 前缀）。 */
  data: string;
  size: number;
  width: number;
  height: number;
}

/** 会话内按需取图：返回完整附件（含 data）。 */
export type AttachmentFetcher = (attachmentId: string) => Promise<ImageAttachmentData>;

export interface AttachmentImageCache {
  urlFor(attachmentId: string): string | null;
  ensure(attachmentId: string): void;
  retry(attachmentId: string): void;
  errorFor(attachmentId: string): string | null;
  isLoading(attachmentId: string): boolean;
}

export class ImagePickError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ImagePickError';
    this.code = code;
  }
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** 保证文件名非空、≤256 UTF-8 bytes，并按输出 mime 归一扩展名（与 native 命名一致）。 */
export function attachmentFileName(rawName: string, mimeType: ImageMime): string {
  const ext = mimeType === 'image/png' ? '.png' : '.jpg';
  let base = (rawName || '').trim().replace(/[\\/]/g, '_');
  // 去掉既有图片扩展名再统一补目标扩展名，避免 photo.png.jpg。
  base = base.replace(/\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i, '');
  if (!base) base = 'image';
  while (utf8Bytes(base + ext) > IMAGE_NAME_MAX_BYTES && base.length > 0) {
    base = base.slice(0, Math.max(1, Math.floor(base.length * 0.8)));
  }
  if (!base) base = 'image';
  return base + ext;
}

function fileToBytes(file: File | Blob): Promise<Uint8Array> {
  return file.arrayBuffer().then((buf) => new Uint8Array(buf));
}

function bytesToBase64(bytes: Uint8Array): string {
  // 分块拼接避免参数上限；归一化后已 ≤16MiB，开销可控。
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}

function loadImage(blob: Blob, t: TranslateFn): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new ImagePickError('IMAGE_DECODE_FAILED', t('无法解码所选图片', 'Unable to decode the selected image')));
    };
    img.src = url;
  });
}

function drawToCanvas(img: CanvasImageSource, width: number, height: number, t: TranslateFn): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new ImagePickError('IMAGE_ENCODE_FAILED', t('当前环境不支持图片处理', 'Image processing is not supported in this environment'));
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasBytes(canvas: HTMLCanvasElement, type: ImageMime, t: TranslateFn, quality?: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new ImagePickError('IMAGE_ENCODE_FAILED', t('图片压缩失败', 'Failed to compress image')));
          return;
        }
        fileToBytes(blob).then(resolve, () => reject(new ImagePickError('IMAGE_ENCODE_FAILED', t('图片压缩失败', 'Failed to compress image'))));
      },
      type,
      quality,
    );
  });
}

function hasAlphaFast(source: CanvasImageSource, width: number, height: number, t: TranslateFn): boolean {
  // 低分辨率采样判断是否存在透明像素；不透明则优先 JPEG 以换取体积。
  const probe = 64;
  const canvas = drawToCanvas(source, Math.min(probe, Math.max(1, Math.round(width))), Math.min(probe, Math.max(1, Math.round(height))), t);
  const ctx = canvas.getContext('2d');
  if (!ctx) return true;
  try {
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * 归一化到合同约束：最长边 ≤16384、文件 ≤16MiB、mime PNG/JPEG。
 * canvas 软像素预算 32Mi px：超预算来源自动缩放进预算（内存保护，不直接报超限）。
 * JPEG 逐步降质；仍超限则等比缩放后重试；仍超限抛 IMAGE_TOO_LARGE，调用方必须可见化且不静默丢弃草稿。
 */
export async function normalizeImageFile(
  file: File | Blob,
  name?: string,
  t: TranslateFn = defaultImageText,
): Promise<PickedImageSource> {
  const img = await loadImage(file, t);
  const sourceW = img.naturalWidth || img.width;
  const sourceH = img.naturalHeight || img.height;
  if (!sourceW || !sourceH) throw new ImagePickError('IMAGE_DECODE_FAILED', t('无法读取图片尺寸', 'Unable to read image dimensions'));

  // 先按长边，再按 canvas 软像素预算取更严的缩放（防 16384² 级内存峰值）。
  let scale = Math.min(
    1,
    IMAGE_MAX_EDGE / Math.max(sourceW, sourceH),
    Math.sqrt(IMAGE_MAX_PIXELS / (sourceW * sourceH)),
  );
  const preferJpeg = (file.type === 'image/jpeg' || file.type === 'image/jpg' || file.type === 'image/webp' || file.type === '')
    && !hasAlphaFast(img, sourceW, sourceH, t);

  for (let pass = 0; pass <= MAX_SCALE_PASSES; pass += 1) {
    const w = Math.max(1, Math.round(sourceW * scale));
    const h = Math.max(1, Math.round(sourceH * scale));
    const canvas = drawToCanvas(img, w, h, t);
    const mime: ImageMime = preferJpeg || file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    if (mime === 'image/jpeg') {
      for (const q of JPEG_QUALITY_STEPS) {
        const bytes = await canvasBytes(canvas, 'image/jpeg', t, q);
        if (bytes.length <= IMAGE_MAX_BYTES) {
          return { name: attachmentFileName(name ?? '', 'image/jpeg'), mimeType: 'image/jpeg', data: bytesToBase64(bytes), size: bytes.length, width: w, height: h };
        }
      }
    } else {
      const bytes = await canvasBytes(canvas, 'image/png', t);
      if (bytes.length <= IMAGE_MAX_BYTES) {
        return { name: attachmentFileName(name ?? '', 'image/png'), mimeType: 'image/png', data: bytesToBase64(bytes), size: bytes.length, width: w, height: h };
      }
    }
    scale *= 0.7;
  }
  throw new ImagePickError('IMAGE_TOO_LARGE', t('图片超出大小限制（16MiB）', 'Image exceeds the 16MiB size limit'));
}

/** 从剪贴板 DataTransfer 提取所有 image/* File（优先 files，空则回退 items.getAsFile()，不重复添加）。 */
export function extractPastedImageFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const fromFiles = Array.from(clipboardData.files ?? []).filter((file) => file.type.startsWith('image/'));
  if (fromFiles.length > 0) return fromFiles;
  const fromItems: File[] = [];
  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  return fromItems;
}

/** 浏览器/桌面选图入口：多选、逐个归一化；任一张失败整体中止并抛错（不上传半成品）。
 *  onSettled 在选图完成（成功/取消）后调用，便于释放"选择中"锁。 */
export function pickImagesFromInput(options: {
  multiple?: boolean;
  onPicked: (files: File[]) => Promise<void>;
  onSettled?: () => void;
}): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  if (options.multiple !== false) input.multiple = true;
  input.onchange = () => {
    const files = Array.from(input.files ?? []);
    if (files.length === 0) {
      options.onSettled?.();
      return;
    }
    void options.onPicked(files).finally(() => options.onSettled?.());
  };
  input.addEventListener('cancel', () => options.onSettled?.());
  input.click();
}

/** 附件内容 SHA-256 的小写 hex（与 backend id 规则一致）；用于客户端重复选择去重。 */
export async function attachmentIdOf(dataBase64: string): Promise<string> {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

interface AttachmentCacheEntry {
  url: string | null;
  error: string | null;
  loading: boolean;
  generation: number;
}

interface FetcherCacheStore {
  entries: Map<string, AttachmentCacheEntry>;
  listeners: Set<() => void>;
}

const SHARED_FETCHER_CACHE = new WeakMap<AttachmentFetcher, FetcherCacheStore>();

function createFetcherCacheStore(): FetcherCacheStore {
  return {
    entries: new Map<string, AttachmentCacheEntry>(),
    listeners: new Set<() => void>(),
  };
}

function getSharedFetcherStore(fetcher: AttachmentFetcher): FetcherCacheStore {
  let store = SHARED_FETCHER_CACHE.get(fetcher);
  if (!store) {
    store = createFetcherCacheStore();
    SHARED_FETCHER_CACHE.set(fetcher, store);
  }
  return store;
}

function notifyStoreListeners(store: FetcherCacheStore): void {
  for (const listener of store.listeners) {
    listener();
  }
}

function pruneFetcherStore(store: FetcherCacheStore): void {
  if (store.entries.size <= MAX_CACHED_IMAGES_PER_FETCHER) return;
  for (const [key, entry] of store.entries) {
    if (store.entries.size <= MAX_CACHED_IMAGES_PER_FETCHER) break;
    if (!entry.loading) {
      store.entries.delete(key);
    }
  }
}

/** 会话内按需取图：按 fetcher 共享内存 attachmentId → dataURL 缓存；不落盘、不进 localStorage。 */
export function useAttachmentImageCache(
  fetcher: AttachmentFetcher | null,
  translate?: TranslateFn,
): AttachmentImageCache {
  const fallbackT = useText();
  const translateRef = useRef<TranslateFn>(translate ?? fallbackT);
  translateRef.current = translate ?? fallbackT;
  const localStoreRef = useRef<FetcherCacheStore | null>(null);
  if (!localStoreRef.current) {
    localStoreRef.current = createFetcherCacheStore();
  }
  const store = fetcher ? getSharedFetcherStore(fetcher) : localStoreRef.current;
  const [, bump] = useState(0);

  useEffect(() => {
    const onUpdate = () => bump((v) => v + 1);
    store.listeners.add(onUpdate);
    return () => {
      store.listeners.delete(onUpdate);
    };
  }, [store]);

  useEffect(() => () => {
    localStoreRef.current?.entries.clear();
  }, []);

  const fetchAttachment = useCallback((attachmentId: string, forceRetry: boolean) => {
    if (!attachmentId) return;
    const t = translateRef.current;
    const cur = store.entries.get(attachmentId);
    if (!forceRetry) {
      if (cur?.loading || cur?.error) return;
      if (cur?.url) {
        // Refresh LRU order on cache hit without refetching.
        store.entries.delete(attachmentId);
        store.entries.set(attachmentId, cur);
        return;
      }
    }
    const generation = (cur?.generation ?? 0) + 1;
    store.entries.set(attachmentId, { url: null, error: null, loading: true, generation });
    notifyStoreListeners(store);

    if (!fetcher) {
      store.entries.set(attachmentId, {
        url: null,
        error: t('无法读取附件', 'Unable to read attachment'),
        loading: false,
        generation,
      });
      notifyStoreListeners(store);
      return;
    }

    void fetcher(attachmentId).then(
      (full) => {
        const latest = store.entries.get(attachmentId);
        if (!latest || latest.generation !== generation || !latest.loading) return;
        const url = 'data:' + full.mimeType + ';base64,' + full.data;
        store.entries.delete(attachmentId);
        store.entries.set(attachmentId, { url, error: null, loading: false, generation });
        pruneFetcherStore(store);
        notifyStoreListeners(store);
      },
      (e) => {
        const latest = store.entries.get(attachmentId);
        if (!latest || latest.generation !== generation) return;
        const message = e instanceof Error ? e.message : String(e);
        store.entries.set(attachmentId, {
          url: null,
          error: message || t('读取失败', 'Failed to load'),
          loading: false,
          generation,
        });
        notifyStoreListeners(store);
      },
    );
  }, [fetcher, store]);

  const ensure = useCallback((attachmentId: string) => {
    fetchAttachment(attachmentId, false);
  }, [fetchAttachment]);

  const retry = useCallback((attachmentId: string) => {
    fetchAttachment(attachmentId, true);
  }, [fetchAttachment]);

  const urlFor = useCallback((attachmentId: string): string | null => {
    return store.entries.get(attachmentId)?.url ?? null;
  }, [store]);

  const errorFor = useCallback((attachmentId: string): string | null => {
    return store.entries.get(attachmentId)?.error ?? null;
  }, [store]);

  const isLoading = useCallback((attachmentId: string): boolean => {
    return store.entries.get(attachmentId)?.loading === true;
  }, [store]);

  return useMemo(
    () => ({ urlFor, ensure, retry, errorFor, isLoading }),
    [urlFor, ensure, retry, errorFor, isLoading],
  );
}

const SENT_IMAGE_MAX_HEIGHT = 'var(--sent-image-max-h, min(70vh, 600px))';
const SENT_IMAGE_FALLBACK_MAX_WIDTH = '320px';

function hasValidImageDimensions(width: unknown, height: unknown): boolean {
  return (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  );
}

/**
 * 为已发送图片占位与加载后的 <img> 计算完全一致的容器尺寸约束：
 * - 有元数据时使用 aspect-ratio: width / height 与同一套 width / max-width / max-height
 *   （max-width 同时受 max-height * (width / height) 与原图宽度限制，保证竖图/小图加载前后尺寸完全一致）；
 * - 缺少元数据时回退到 4 / 3 占位比例。
 */
export function resolveSentAttachmentBoxStyle(
  width: number | undefined,
  height: number | undefined,
  options?: { forLoadedImage?: boolean },
): CSSProperties {
  if (hasValidImageDimensions(width, height)) {
    const w = Math.round(width as number);
    const h = Math.round(height as number);
    const ratio = Number((w / h).toFixed(6));
    return {
      aspectRatio: `${w} / ${h}`,
      width: '100%',
      maxWidth: `min(100%, ${w}px, calc(${SENT_IMAGE_MAX_HEIGHT} * ${ratio}))`,
      height: 'auto',
      maxHeight: SENT_IMAGE_MAX_HEIGHT,
      marginInline: 'auto',
      ...(options?.forLoadedImage ? { display: 'block', objectFit: 'contain' } : {}),
    };
  }
  if (options?.forLoadedImage) {
    return {
      display: 'block',
      width: 'auto',
      height: 'auto',
      maxWidth: '100%',
      maxHeight: SENT_IMAGE_MAX_HEIGHT,
      objectFit: 'contain',
      marginInline: 'auto',
    };
  }
  return {
    aspectRatio: '4 / 3',
    width: '100%',
    maxWidth: `min(100%, ${SENT_IMAGE_FALLBACK_MAX_WIDTH}, calc(${SENT_IMAGE_MAX_HEIGHT} * 1.333333))`,
    height: 'auto',
    maxHeight: SENT_IMAGE_MAX_HEIGHT,
    marginInline: 'auto',
  };
}

const IMAGE_OUTLINE_STYLE: CSSProperties = {
  outline: '1px solid var(--image-outline)',
  outlineOffset: '-1px',
};

const LIGHTBOX_OVERLAY_STYLE: CSSProperties = {
  zIndex: 'var(--z-lightbox, 450)',
};

const LIGHTBOX_CONTENT_STYLE: CSSProperties = {
  zIndex: 'calc(var(--z-lightbox, 450) + 1)',
};

function dataUrlToBlob(dataUrl: string, fallbackMime: ImageMime): Blob | null {
  try {
    const comma = dataUrl.indexOf(',');
    if (comma === -1) return null;
    const header = dataUrl.slice(0, comma);
    const base64 = dataUrl.slice(comma + 1);
    const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
    const mime = mimeMatch ? mimeMatch[1] : fallbackMime;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

async function blobToPngBlob(blob: Blob, t: TranslateFn): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const img = await loadImage(blob, t);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const canvas = drawToCanvas(img, w, h, t);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (png) => {
        if (png) resolve(png);
        else reject(new Error('PNG_ENCODE_FAILED'));
      },
      'image/png',
    );
  });
}

async function copyImageToClipboard(
  dataUrl: string,
  mimeType: ImageMime,
  t: TranslateFn,
): Promise<'copied' | 'unsupported' | 'failed'> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    return 'unsupported';
  }
  const rawBlob = dataUrlToBlob(dataUrl, mimeType);
  if (!rawBlob) return 'failed';
  if (rawBlob.type === 'image/png') {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': rawBlob })]);
      return 'copied';
    } catch {
      return 'failed';
    }
  }
  // Pass Promise<Blob> synchronously inside the click gesture so WKWebView/Safari keeps user activation.
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobToPngBlob(rawBlob, t) })]);
    return 'copied';
  } catch {
    try {
      const pngBlob = await blobToPngBlob(rawBlob, t);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      return 'copied';
    } catch {
      return 'failed';
    }
  }
}

function downloadImageDataUrl(dataUrl: string, fileName: string, mimeType: ImageMime): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  let objectUrl: string | null = null;
  try {
    const blob = dataUrlToBlob(dataUrl, mimeType);
    const href = blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? (objectUrl = URL.createObjectURL(blob))
      : dataUrl;
    const link = document.createElement('a');
    link.href = href;
    link.download = fileName;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    if (objectUrl) {
      const urlToRevoke = objectUrl;
      setTimeout(() => {
        try {
          URL.revokeObjectURL(urlToRevoke);
        } catch {
          // Ignore revoke failures on unload.
        }
      }, 1500);
    }
    return true;
  } catch {
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore cleanup errors.
      }
    }
    return false;
  }
}

interface SentGalleryContextValue {
  openAttachment: (attachmentId: string, trigger: HTMLButtonElement | null) => void;
  registerTrigger: (attachmentId: string, trigger: HTMLButtonElement | null) => void;
}

const SentGalleryContext = createContext<SentGalleryContextValue | null>(null);

interface ImageGalleryLightboxProps {
  open: boolean;
  attachments: readonly ImageAttachment[];
  activeIndex: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  cache: AttachmentImageCache;
  getReturnFocusTarget: (attachmentId: string) => HTMLButtonElement | null;
  t: TranslateFn;
}

function ImageGalleryLightbox({
  open,
  attachments,
  activeIndex,
  onIndexChange,
  onClose,
  cache,
  getReturnFocusTarget,
  t,
}: ImageGalleryLightboxProps) {
  const count = attachments.length;
  const safeIndex = count > 0 ? Math.max(0, Math.min(activeIndex, count - 1)) : 0;
  const current = count > 0 ? attachments[safeIndex] : null;
  const isOpen = open && current !== null;

  const contentRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [zoomIndex, setZoomIndex] = useState<number>(DEFAULT_ZOOM_INDEX);
  const [fitSize, setFitSize] = useState<{ width: number; height: number } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'copy' | 'download' | 'warn'; text: string } | null>(null);

  const zoom = ZOOM_STEPS[zoomIndex] ?? 1;
  const currentId = current?.id ?? '';
  const url = currentId ? cache.urlFor(currentId) : null;
  const error = currentId ? cache.errorFor(currentId) : null;
  const canPrev = count > 1 && safeIndex > 0;
  const canNext = count > 1 && safeIndex < count - 1;

  const clearFeedback = useCallback(() => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback(null);
  }, []);

  const showFeedback = useCallback((kind: 'copy' | 'download' | 'warn', text: string, durationMs: number) => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    setFeedback({ kind, text });
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(null);
    }, durationMs);
  }, []);

  useEffect(() => () => {
    if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current);
  }, []);

  // Reset zoom and ephemeral action feedback whenever image changes or lightbox closes.
  useEffect(() => {
    setZoomIndex(DEFAULT_ZOOM_INDEX);
    setFitSize(null);
    setCopyBusy(false);
    clearFeedback();
  }, [currentId, isOpen, clearFeedback]);

  // Ensure active image and prefetch immediate neighbors while gallery is open.
  useEffect(() => {
    if (!isOpen || !current) return;
    cache.ensure(current.id);
    if (safeIndex > 0) cache.ensure(attachments[safeIndex - 1].id);
    if (safeIndex + 1 < count) cache.ensure(attachments[safeIndex + 1].id);
  }, [attachments, cache, count, current, isOpen, safeIndex]);

  // Clear measured fit box on viewport resize so zoom recalculates cleanly.
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;
    const onResize = () => {
      setFitSize(null);
      setZoomIndex(DEFAULT_ZOOM_INDEX);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [isOpen]);

  // Intercept Android hardware / gesture back button via unified LIFO stack.
  useTopLayerClose(isOpen, {
    kind: 'modal',
    getElement: () => contentRef.current,
    onClose,
  });

  const captureFitSizeIfNeeded = useCallback(() => {
    if (zoomIndex !== DEFAULT_ZOOM_INDEX) return;
    const imgEl = imgRef.current;
    if (!imgEl) return;
    const rect = imgEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setFitSize({ width: rect.width, height: rect.height });
    }
  }, [zoomIndex]);

  const handleZoomIn = useCallback(() => {
    if (!url) return;
    captureFitSizeIfNeeded();
    setZoomIndex((idx) => Math.min(ZOOM_STEPS.length - 1, idx + 1));
  }, [captureFitSizeIfNeeded, url]);

  const handleZoomOut = useCallback(() => {
    if (!url) return;
    captureFitSizeIfNeeded();
    setZoomIndex((idx) => Math.max(0, idx - 1));
  }, [captureFitSizeIfNeeded, url]);

  const handleZoomReset = useCallback(() => {
    setZoomIndex(DEFAULT_ZOOM_INDEX);
    setFitSize(null);
  }, []);

  const handleToggleDoubleClickZoom = useCallback(() => {
    if (!url) return;
    if (zoomIndex !== DEFAULT_ZOOM_INDEX) {
      handleZoomReset();
      return;
    }
    captureFitSizeIfNeeded();
    const targetIdx = ZOOM_STEPS.indexOf(2);
    setZoomIndex(targetIdx !== -1 ? targetIdx : ZOOM_STEPS.length - 1);
  }, [captureFitSizeIfNeeded, handleZoomReset, url, zoomIndex]);

  const handlePrev = useCallback(() => {
    if (canPrev) onIndexChange(safeIndex - 1);
  }, [canPrev, onIndexChange, safeIndex]);

  const handleNext = useCallback(() => {
    if (canNext) onIndexChange(safeIndex + 1);
  }, [canNext, onIndexChange, safeIndex]);

  const handleCopyImage = useCallback(async () => {
    if (!url || !current || copyBusy) return;
    setCopyBusy(true);
    try {
      const outcome = await copyImageToClipboard(url, current.mimeType, t);
      if (outcome === 'copied') {
        showFeedback('copy', t('已复制图片', 'Image copied'), 1800);
      } else if (outcome === 'unsupported') {
        showFeedback('warn', t('当前环境不支持复制图片，请改用下载', 'Image copy is unavailable here; use Download instead'), 3200);
      } else {
        showFeedback('warn', t('复制图片失败，请改用下载', 'Could not copy image; use Download instead'), 3200);
      }
    } finally {
      setCopyBusy(false);
    }
  }, [copyBusy, current, showFeedback, t, url]);

  const handleDownloadImage = useCallback(() => {
    if (!url || !current) return;
    const fileName = attachmentFileName(current.name || 'image', current.mimeType);
    const ok = downloadImageDataUrl(url, fileName, current.mimeType);
    if (ok) {
      showFeedback('download', t('已开始下载', 'Download started'), 1800);
    } else {
      showFeedback('warn', t('当前环境无法直接下载图片', 'Unable to download image in this environment'), 2800);
    }
  }, [current, showFeedback, t, url]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'ArrowLeft') {
      if (canPrev) {
        event.preventDefault();
        handlePrev();
      }
      return;
    }
    if (event.key === 'ArrowRight') {
      if (canNext) {
        event.preventDefault();
        handleNext();
      }
      return;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      handleZoomIn();
      return;
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      handleZoomOut();
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      handleZoomReset();
    }
  }, [canNext, canPrev, handleNext, handlePrev, handleZoomIn, handleZoomOut, handleZoomReset]);

  const alt = current?.name || t('图片附件', 'Image attachment');
  const validDims = current ? hasValidImageDimensions(current.width, current.height) : false;
  const lightboxDescription = validDims && current
    ? t(`全屏图片预览，尺寸 ${current.width} × ${current.height}。按 Escape 或点击背景关闭。`, `Full-screen image preview (${current.width} × ${current.height}). Press Escape or click backdrop to close.`)
    : t('全屏图片预览。按 Escape 或点击背景关闭。', 'Full-screen image preview. Press Escape or click backdrop to close.');

  const imageStyle: CSSProperties = useMemo(() => {
    if (zoom === 1) return IMAGE_OUTLINE_STYLE;
    if (fitSize && fitSize.width > 0 && fitSize.height > 0) {
      return {
        ...IMAGE_OUTLINE_STYLE,
        width: `${Math.round(fitSize.width * zoom)}px`,
        height: `${Math.round(fitSize.height * zoom)}px`,
        maxWidth: 'none',
        maxHeight: 'none',
      };
    }
    return {
      ...IMAGE_OUTLINE_STYLE,
      transform: `scale(${zoom})`,
    };
  }, [fitSize, zoom]);

  const zoomPercent = `${Math.round(zoom * 100)}%`;

  return (
    <Dialog.Root open={isOpen} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="image-attachment-viewer pb-lightbox-overlay"
          style={LIGHTBOX_OVERLAY_STYLE}
        />
        <Dialog.Content
          ref={contentRef}
          data-ui-dialog={isOpen ? 'open' : undefined}
          className="image-attachment-viewer-content pb-lightbox-content"
          style={LIGHTBOX_CONTENT_STYLE}
          onKeyDown={handleKeyDown}
          onPointerDownOutside={(event) => {
            if (isEventInsideFloatingUi(event)) event.preventDefault();
          }}
          onFocusOutside={(event) => {
            if (isEventInsideFloatingUi(event)) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (isEventInsideFloatingUi(event)) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (hasOpenFloatingPopover(contentRef.current)) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onCloseAutoFocus={(event) => {
            const target = getReturnFocusTarget(currentId);
            if (target?.isConnected) {
              event.preventDefault();
              target.focus({ preventScroll: true });
            }
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <Dialog.Title className="sr-only">{alt}</Dialog.Title>
          <Dialog.Description className="sr-only">{lightboxDescription}</Dialog.Description>

          <div className="pb-lightbox-topbar">
            <div className="pb-lightbox-meta">
              {count > 1 ? (
                <span className="pb-lightbox-counter tabular-nums" aria-live="polite">
                  {`${safeIndex + 1} / ${count}`}
                </span>
              ) : null}
              <span className="pb-lightbox-name" title={alt}>{alt}</span>
            </div>

            <div className="pb-lightbox-controls">
              <div className="pb-lightbox-group" role="group" aria-label={t('缩放控制', 'Zoom controls')}>
                <button
                  type="button"
                  className="pb-lightbox-btn"
                  disabled={!url || zoomIndex <= 0}
                  onClick={handleZoomOut}
                  aria-label={t('缩小', 'Zoom out')}
                  title={t('缩小 (-)', 'Zoom out (-)')}
                >
                  <ZoomOut size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pb-lightbox-btn pb-lightbox-zoom-label tabular-nums"
                  disabled={!url || zoom === 1}
                  onClick={handleZoomReset}
                  aria-label={`${zoomPercent} · ${t('重置缩放为 100%', 'Reset zoom to 100%')}`}
                  title={t('重置缩放 (0)', 'Reset zoom (0)')}
                >
                  {zoomPercent}
                </button>
                <button
                  type="button"
                  className="pb-lightbox-btn"
                  disabled={!url || zoomIndex >= ZOOM_STEPS.length - 1}
                  onClick={handleZoomIn}
                  aria-label={t('放大', 'Zoom in')}
                  title={t('放大 (+)', 'Zoom in (+)')}
                >
                  <ZoomIn size={16} aria-hidden="true" />
                </button>
              </div>

              <div className="pb-lightbox-group" role="group" aria-label={t('图片操作', 'Image actions')}>
                <button
                  type="button"
                  className={`pb-lightbox-btn pb-lightbox-btn-text${feedback?.kind === 'copy' ? ' is-success' : ''}`}
                  disabled={!url || copyBusy}
                  onClick={() => { void handleCopyImage(); }}
                  aria-label={feedback?.kind === 'copy' ? t('已复制', 'Copied') : t('复制图片', 'Copy image')}
                  title={t('复制图片', 'Copy image')}
                >
                  {feedback?.kind === 'copy' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                  <span className="pb-lightbox-btn-label">
                    {feedback?.kind === 'copy' ? t('已复制', 'Copied') : t('复制', 'Copy')}
                  </span>
                </button>
                <button
                  type="button"
                  className={`pb-lightbox-btn pb-lightbox-btn-text${feedback?.kind === 'download' ? ' is-success' : ''}`}
                  disabled={!url}
                  onClick={handleDownloadImage}
                  aria-label={t('下载图片', 'Download image')}
                  title={t('下载图片', 'Download image')}
                >
                  {feedback?.kind === 'download' ? <Check size={15} aria-hidden="true" /> : <Download size={15} aria-hidden="true" />}
                  <span className="pb-lightbox-btn-label">{t('下载', 'Download')}</span>
                </button>
              </div>

              <Dialog.Close asChild>
                <button
                  type="button"
                  className="image-attachment-viewer-close pb-lightbox-close"
                  aria-label={t('关闭', 'Close')}
                  title={t('关闭 (Esc)', 'Close (Esc)')}
                >
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
          </div>

          <div className="pb-lightbox-stage-wrap">
            {count > 1 ? (
              <button
                type="button"
                className="pb-lightbox-nav is-prev"
                disabled={!canPrev}
                onClick={handlePrev}
                aria-label={t('上一张', 'Previous image')}
                title={t('上一张 (←)', 'Previous image (←)')}
              >
                <ChevronLeft size={22} aria-hidden="true" />
              </button>
            ) : null}

            <div
              className="pb-lightbox-stage"
              onClick={(e) => {
                if (e.target === e.currentTarget) onClose();
              }}
            >
              {url ? (
                <img
                  ref={imgRef}
                  src={url}
                  alt={alt}
                  className={`pb-lightbox-img${zoom > 1 ? ' is-zoomed' : ''}`}
                  style={imageStyle}
                  onDoubleClick={handleToggleDoubleClickZoom}
                />
              ) : error && current ? (
                <div className="pb-lightbox-state" role="status">
                  <span>{t('图片读取失败', 'Failed to load image')}</span>
                  <button
                    type="button"
                    className="pb-lightbox-retry-btn"
                    onClick={() => cache.retry(current.id)}
                  >
                    <RotateCw size={14} aria-hidden="true" />
                    <span>{t('重试', 'Retry')}</span>
                  </button>
                </div>
              ) : (
                <div className="pb-lightbox-state" role="status">
                  <span>{t('加载中…', 'Loading…')}</span>
                </div>
              )}
            </div>

            {count > 1 ? (
              <button
                type="button"
                className="pb-lightbox-nav is-next"
                disabled={!canNext}
                onClick={handleNext}
                aria-label={t('下一张', 'Next image')}
                title={t('下一张 (→)', 'Next image (→)')}
              >
                <ChevronRight size={22} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {feedback ? (
            <div
              className={`pb-lightbox-feedback${feedback.kind === 'warn' ? ' is-warn' : ' is-success'}`}
              role="status"
              aria-live="polite"
            >
              {feedback.text}
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 缩略图：上传后/历史中的 ImageAttachment 元数据，点击放大；失败显示可读错误与重试入口。 */
export function ImageAttachmentThumb({ attachment, fetcher, disabled, onRemove, sent = false, t }: {
  attachment: ImageAttachment;
  fetcher: AttachmentFetcher | null;
  disabled?: boolean;
  onRemove?: () => void;
  /** 消息流已发送附件：占位与加载后图片使用完全一致的 aspect-ratio / width / max-height 约束。 */
  sent?: boolean;
  t: (zh: string, en: string) => string;
}) {
  const gallery = useContext(SentGalleryContext);
  const cache = useAttachmentImageCache(fetcher, t);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const url = cache.urlFor(attachment.id);
  const error = cache.errorFor(attachment.id);

  useEffect(() => {
    cache.ensure(attachment.id);
  }, [cache, attachment.id]);

  const setTriggerNode = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    gallery?.registerTrigger(attachment.id, node);
  }, [attachment.id, gallery]);

  const handleOpen = useCallback(() => {
    if (!url) return;
    if (gallery) {
      gallery.openAttachment(attachment.id, triggerRef.current);
      return;
    }
    setOpen(true);
  }, [attachment.id, gallery, url]);

  const handleRetry = useCallback(() => {
    if (disabled) return;
    cache.retry(attachment.id);
  }, [attachment.id, cache, disabled]);

  const alt = attachment.name || t('图片附件', 'Image attachment');
  const validDims = hasValidImageDimensions(attachment.width, attachment.height);
  const placeholderStyle = sent
    ? resolveSentAttachmentBoxStyle(attachment.width, attachment.height)
    : undefined;
  const loadedImageStyle: CSSProperties = sent
    ? {
        ...resolveSentAttachmentBoxStyle(attachment.width, attachment.height, { forLoadedImage: true }),
        ...IMAGE_OUTLINE_STYLE,
      }
    : IMAGE_OUTLINE_STYLE;

  const singleAttachmentList = useMemo(() => [attachment], [attachment]);
  const getStandaloneFocusTarget = useCallback(() => triggerRef.current, []);

  return (
    <span className="image-attachment" data-attachment-id={attachment.id}>
      {url ? (
        <button
          ref={setTriggerNode}
          type="button"
          className="image-attachment-open"
          data-loaded="true"
          onClick={handleOpen}
          aria-label={t(`预览图片：${alt}`, `Preview image: ${alt}`)}
          aria-haspopup="dialog"
          title={alt}
        >
          <img
            src={url}
            alt={alt}
            width={validDims ? attachment.width : undefined}
            height={validDims ? attachment.height : undefined}
            style={loadedImageStyle}
          />
        </button>
      ) : error ? (
        sent ? (
          <span className="image-attachment-error pb-image-error-box" role="status">
            <span className="pb-image-error-text">{t('图片读取失败', 'Failed to load image')}</span>
            <button
              ref={setTriggerNode}
              type="button"
              className="pb-image-retry-btn"
              disabled={disabled}
              onClick={handleRetry}
              title={t('重新加载图片', 'Retry loading image')}
            >
              <RotateCw size={13} aria-hidden="true" />
              <span>{t('重试', 'Retry')}</span>
            </button>
          </span>
        ) : (
          <button
            ref={setTriggerNode}
            type="button"
            className="image-attachment-open pb-image-retry-thumb"
            disabled={disabled}
            onClick={handleRetry}
            aria-label={t('图片读取失败，点击重试', 'Failed to load image, click to retry')}
            title={t('图片读取失败，点击重试', 'Failed to load image, click to retry')}
          >
            <span className="image-attachment-error pb-image-error-compact" role="status">
              <RotateCw size={14} aria-hidden="true" />
              <span>{t('重试', 'Retry')}</span>
            </span>
          </button>
        )
      ) : (
        <button
          ref={setTriggerNode}
          type="button"
          className="image-attachment-open"
          aria-label={t(`加载中… ${alt}`, `Loading… ${alt}`)}
          aria-busy="true"
          aria-disabled="true"
          title={alt}
        >
          <span className="image-attachment-loading" role="status" style={placeholderStyle}>
            {t('加载中…', 'Loading…')}
          </span>
        </button>
      )}
      {onRemove ? (
        <button
          type="button"
          className="remove-attachment"
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          aria-label={t(`移除图片：${alt}`, `Remove image: ${alt}`)}
          title={t('移除', 'Remove')}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      ) : null}
      {!gallery ? (
        <ImageGalleryLightbox
          open={open && Boolean(url)}
          attachments={singleAttachmentList}
          activeIndex={0}
          onIndexChange={() => {}}
          onClose={() => setOpen(false)}
          cache={cache}
          getReturnFocusTarget={getStandaloneFocusTarget}
          t={t}
        />
      ) : null}
    </span>
  );
}

/** 消息流中的附件区（sent）：只读、按需取图、提供多图画廊灯箱上下文，不显示 base64。 */
export function SentAttachments({ attachments, fetcher }: {
  attachments: ImageAttachment[];
  fetcher: AttachmentFetcher | null;
}) {
  const t = useText();
  const cache = useAttachmentImageCache(fetcher, t);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const triggerMapRef = useRef(new Map<string, HTMLButtonElement>());
  const openerTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (activeIndex === null) return;
    if (attachments.length === 0) {
      setActiveIndex(null);
      return;
    }
    if (activeIndex >= attachments.length) {
      setActiveIndex(attachments.length - 1);
    }
  }, [activeIndex, attachments.length]);

  const registerTrigger = useCallback((attachmentId: string, trigger: HTMLButtonElement | null) => {
    if (trigger) {
      triggerMapRef.current.set(attachmentId, trigger);
    } else {
      triggerMapRef.current.delete(attachmentId);
    }
  }, []);

  const openAttachment = useCallback((attachmentId: string, trigger: HTMLButtonElement | null) => {
    const idx = attachments.findIndex((att) => att.id === attachmentId);
    if (idx === -1) return;
    openerTriggerRef.current = trigger;
    setActiveIndex(idx);
  }, [attachments]);

  const getReturnFocusTarget = useCallback((attachmentId: string): HTMLButtonElement | null => {
    return triggerMapRef.current.get(attachmentId) ?? openerTriggerRef.current;
  }, []);

  const galleryValue = useMemo<SentGalleryContextValue>(
    () => ({ openAttachment, registerTrigger }),
    [openAttachment, registerTrigger],
  );

  if (!attachments.length) return null;
  return (
    <SentGalleryContext.Provider value={galleryValue}>
      <div
        className="attachments sent"
        data-gallery={attachments.length > 1 || undefined}
        role="group"
        aria-label={t(`附件（${attachments.length}）`, `Attachments (${attachments.length})`)}
      >
        {attachments.map((att) => (
          <ImageAttachmentThumb key={att.id} attachment={att} fetcher={fetcher} sent t={t} />
        ))}
      </div>
      <ImageGalleryLightbox
        open={activeIndex !== null}
        attachments={attachments}
        activeIndex={activeIndex ?? 0}
        onIndexChange={setActiveIndex}
        onClose={() => setActiveIndex(null)}
        cache={cache}
        getReturnFocusTarget={getReturnFocusTarget}
        t={t}
      />
    </SentGalleryContext.Provider>
  );
}
