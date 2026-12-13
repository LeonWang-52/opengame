import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import qrcode from 'qrcode-generator';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  HTML_COMMUNITY_CATEGORY_META,
  inferHtmlCategoryFromMetadata,
  type HtmlCommunityCategory,
  type HtmlCommunityItem,
} from '../../../../shared/html-community';
import { Checkbox } from '../../components/ui/Checkbox';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useAccountSummary } from '../AccountSettings';
import { startDirectAccountSignIn } from '../directSignIn';
import { HtmlCommunityApiError, htmlCommunityClient } from './htmlCommunityClient';
import { CATEGORY_VISUAL_META } from './htmlCommunityVisuals';
import {
  buildHtmlEmbedCode,
  buildShareOnXUrl,
  extractDroppedFiles,
  formatByteSize,
  normalizePastedHtmlDocument,
  packPreparedBundleForUpload,
  prepareOptimizedUploadBundle,
  type PreparedClientUploadBundle,
} from './htmlDropIngestion';

type UploadSourceTab = 'files' | 'paste' | 'project';
type UploadStep = 1 | 2 | 3;
type CoverPreviewTab = 'desktop' | 'mobile' | 'card';
type ConfettiMode = 'celebrate' | 'share' | 'micro';
type ConfettiBurst = { id: number; mode: ConfettiMode };

type ConfettiParticle = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  delayMs: number;
  size: number;
  aspect: number;
  rotation: number;
  vRot: number;
  wobblePhase: number;
  wobbleSpeed: number;
  color: string;
  shape: 'ribbon' | 'circle' | 'diamond' | 'star';
  alpha: number;
};

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Interactive Orbit Card</title>
  <meta name="description" content="A lightweight interactive HTML widget ready for instant cloud sharing." />
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: linen; color: sienna; font-family: system-ui, sans-serif; }
    .card { padding: 28px; border-radius: 20px; background: white; width: min(360px, 90vw); text-align: center; box-shadow: 0 18px 40px tan; }
    button { margin-top: 16px; padding: 10px 20px; border: 0; border-radius: 999px; background: coral; color: white; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Interactive HTML</h1>
    <p id="count">Clicks: 0</p>
    <button id="btn">Tap to test</button>
  </main>
  <script>
    let n = 0;
    document.getElementById('btn').onclick = () => {
      n += 1;
      document.getElementById('count').textContent = 'Clicks: ' + n;
    };
  </script>
</body>
</html>`;

function buildQrDataUrl(url: string): string | null {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    return qr.createDataURL(4, 2);
  } catch {
    return null;
  }
}

function resolveProjectPreviewUrl(targetKind: string, targetId: string): string | null {
  if (!targetId) return null;
  if (targetKind === 'design') return `/motion-api/design/raw/${encodeURIComponent(targetId)}/index.html`;
  if (targetKind === 'game') return `/motion-api/games/${encodeURIComponent(targetId)}/play/`;
  return null;
}

function readConfettiPalette(): string[] {
  const fallbacks = ['limegreen', 'mediumpurple', 'skyblue', 'mediumseagreen', 'gold', 'springgreen'];
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallbacks;
  const styles = getComputedStyle(document.documentElement);
  const vars = [
    '--motion-accent',
    '--motion-creative-video',
    '--motion-creative-agent',
    '--motion-creative-image',
    '--motion-creative-audio',
    '--motion-success',
  ];
  const palette = vars.map((name, idx) => styles.getPropertyValue(name).trim() || fallbacks[idx]!);
  return palette.filter(Boolean);
}

function drawStarShape(ctx: CanvasRenderingContext2D, radius: number) {
  const inner = radius * 0.45;
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? radius : inner;
    const angle = (Math.PI / 5) * i - Math.PI / 2;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

function ConfettiCannon({ burst }: { burst: ConfettiBurst | null }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!burst || burst.id <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1280);
    const height = canvas.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 800);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const palette = readConfettiPalette();
    const shapes: ConfettiParticle['shape'][] = ['ribbon', 'ribbon', 'star', 'diamond', 'circle'];
    const particles: ConfettiParticle[] = [];

    const pushVolley = (
      count: number,
      originX: number,
      originY: number,
      baseAngle: number,
      spread: number,
      minSpeed: number,
      maxSpeed: number,
      delayMs: number,
      starBias = false,
    ) => {
      for (let i = 0; i < count; i++) {
        const angle = baseAngle + (Math.random() - 0.5) * spread;
        const speed = minSpeed + Math.random() * (maxSpeed - minSpeed);
        const shape = starBias && i % 2 === 0 ? 'star' : shapes[i % shapes.length]!;
        particles.push({
          x: originX + (Math.random() - 0.5) * 28,
          y: originY + (Math.random() - 0.5) * 20,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - Math.random() * 2.4,
          delayMs,
          size: 5.5 + Math.random() * 6.5,
          aspect: 0.45 + Math.random() * 0.5,
          rotation: Math.random() * Math.PI * 2,
          vRot: (Math.random() - 0.5) * 0.28,
          wobblePhase: Math.random() * Math.PI * 2,
          wobbleSpeed: 0.08 + Math.random() * 0.11,
          color: palette[(i + Math.floor(delayMs / 80)) % palette.length]!,
          shape,
          alpha: 1,
        });
      }
    };

    if (burst.mode === 'celebrate') {
      // Twin diagonal floor-to-sky ceremonial cannons + center crown + golden side shimmer
      pushVolley(48, width * 0.14, height * 0.66, -Math.PI * 0.34, 0.72, 8.5, 16.5, 0);
      pushVolley(48, width * 0.86, height * 0.66, -Math.PI * 0.66, 0.72, 8.5, 16.5, 0);
      pushVolley(48, width * 0.5, height * 0.24, -Math.PI * 0.5, Math.PI * 1.4, 5.5, 12.5, 240, true);
      pushVolley(18, width * 0.24, height * 0.38, -Math.PI * 0.38, 0.8, 6.5, 13, 520, true);
      pushVolley(18, width * 0.76, height * 0.38, -Math.PI * 0.62, 0.8, 6.5, 13, 520, true);
    } else if (burst.mode === 'share') {
      pushVolley(44, width * 0.6, height * 0.56, -Math.PI * 0.5, 1.35, 6, 13.5, 0, true);
    } else {
      pushVolley(24, width * 0.5, height * 0.26, -Math.PI * 0.5, Math.PI * 1.25, 4.2, 9.2, 0, true);
    }

    let raf = 0;
    const start = performance.now();
    const maxDurationMs = burst.mode === 'celebrate' ? 3500 : burst.mode === 'share' ? 1900 : 1350;

    const tick = (now: number) => {
      const elapsed = now - start;
      ctx.clearRect(0, 0, width, height);
      let alive = false;

      for (const p of particles) {
        const activeElapsed = elapsed - p.delayMs;
        if (activeElapsed < 0) {
          alive = true;
          continue;
        }

        p.vx *= 0.985;
        p.vy = p.vy * 0.986 + 0.23;
        p.wobblePhase += p.wobbleSpeed;
        p.x += p.vx + Math.sin(p.wobblePhase) * 0.7;
        p.y += p.vy;
        p.rotation += p.vRot;

        const fadeStart = Math.max(600, maxDurationMs - p.delayMs - 1100);
        if (activeElapsed > fadeStart) {
          p.alpha = Math.max(0, 1 - (activeElapsed - fadeStart) / 1100);
        }
        if (p.alpha <= 0.01 || p.y > height + 36) continue;
        alive = true;

        ctx.save();
        ctx.globalAlpha = p.alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        ctx.scale(1, Math.max(0.28, Math.abs(Math.cos(p.wobblePhase))));
        ctx.fillStyle = p.color;

        if (p.shape === 'circle') {
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.45, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.shape === 'star') {
          drawStarShape(ctx, p.size * 0.68);
        } else if (p.shape === 'diamond') {
          const half = p.size * 0.55;
          ctx.beginPath();
          ctx.moveTo(0, -half);
          ctx.lineTo(half, 0);
          ctx.lineTo(0, half);
          ctx.lineTo(-half, 0);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillRect(-p.size * 0.5, -p.size * p.aspect * 0.5, p.size, p.size * p.aspect);
        }
        ctx.restore();
      }

      if (alive && elapsed < maxDurationMs) {
        raf = requestAnimationFrame(tick);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
    };

    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      ctx.clearRect(0, 0, width, height);
    };
  }, [burst]);

  if (!burst || burst.id <= 0) return null;
  return (
    <canvas
      ref={canvasRef}
      className="om-html-confetti-viewport"
      data-mode={burst.mode}
      aria-hidden="true"
    />
  );
}

function LiveCoverFrame({
  src,
  srcDoc,
  title,
  category,
  variant,
}: {
  src?: string | null;
  srcDoc?: string | null;
  title: string;
  category: HtmlCommunityCategory;
  variant: 'mini' | 'desktop' | 'mobile';
}) {
  const [loaded, setLoaded] = useState(false);
  const visual = CATEGORY_VISUAL_META[category];

  useEffect(() => {
    setLoaded(false);
  }, [src, srcDoc]);

  const hasFrame = Boolean(srcDoc || src);
  if (!hasFrame) {
    return (
      <div className="om-html-cover-fallback" data-category={category} data-variant={variant}>
        <span className="om-html-cover-fallback-icon">
          <RemixIcon name={visual.fillIcon} size={variant === 'mini' ? 16 : 24} />
        </span>
        {variant !== 'mini' && <span className="om-html-cover-fallback-title">{title}</span>}
      </div>
    );
  }

  return (
    <div className="om-html-cover-frame-root" data-loaded={loaded || undefined} data-variant={variant}>
      {!loaded && (
        <div className="om-html-cover-skeleton" aria-hidden="true">
          <RemixIcon name={visual.fillIcon} size={variant === 'mini' ? 14 : 22} />
        </div>
      )}
      {srcDoc ? (
        <iframe
          className="om-html-cover-iframe"
          data-variant={variant}
          srcDoc={srcDoc}
          title={title}
          sandbox="allow-scripts"
          tabIndex={-1}
          onLoad={() => setLoaded(true)}
        />
      ) : (
        <iframe
          className="om-html-cover-iframe"
          data-variant={variant}
          src={src!}
          title={title}
          sandbox="allow-scripts allow-same-origin"
          tabIndex={-1}
          onLoad={() => setLoaded(true)}
        />
      )}
    </div>
  );
}

export function HtmlCommunityUploadDialog({
  open,
  initialFiles,
  initialHtml,
  updatingItem,
  onClose,
  onUploaded,
  onOpenProfile,
  onNotify,
}: {
  open: boolean;
  initialFiles?: File[] | null;
  initialHtml?: string | null;
  updatingItem?: HtmlCommunityItem | null;
  onClose: () => void;
  onUploaded: (result: { item: HtmlCommunityItem; notice: string }) => void;
  onOpenProfile: () => void;
  onNotify?: (message: string, variant?: 'info' | 'error') => void;
}) {
  const { t } = useI18n();
  const { account } = useAccountSummary();
  const signedIn = account?.state === 'signed-in';
  const fileInputId = useId();

  const [step, setStep] = useState<UploadStep>(1);
  const [sourceTab, setSourceTab] = useState<UploadSourceTab>('files');
  const [dragging, setDragging] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [preparedBundle, setPreparedBundle] = useState<PreparedClientUploadBundle | null>(null);
  const [analyzingBundle, setAnalyzingBundle] = useState(false);
  const [htmlCode, setHtmlCode] = useState('');
  const [debouncedHtmlCode, setDebouncedHtmlCode] = useState('');
  const [localHtmlPreview, setLocalHtmlPreview] = useState<string | null>(null);
  const [projects, setProjects] = useState<Array<{ targetKind: 'design' | 'game' | 'motion'; targetId: string; title: string }>>([]);
  const [selectedProjectKey, setSelectedProjectKey] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<HtmlCommunityCategory>('web-apps');
  const [tagsInput, setTagsInput] = useState('');
  const [allowRemix, setAllowRemix] = useState(true);
  const [submitToCommunity, setSubmitToCommunity] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [publishStage, setPublishStage] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [needsSignInPrompt, setNeedsSignInPrompt] = useState(false);
  const [result, setResult] = useState<{ item: HtmlCommunityItem; notice: string } | null>(null);
  const [coverTab, setCoverTab] = useState<CoverPreviewTab>('desktop');
  const [confettiBurst, setConfettiBurst] = useState<ConfettiBurst | null>(null);
  const [copied, setCopied] = useState(false);
  const [embedCopied, setEmbedCopied] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<string | null>(null);
  const [justShared, setJustShared] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const stageTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const analysisSeqRef = useRef(0);

  const fireConfetti = (mode: ConfettiMode) => {
    setConfettiBurst(prev => ({ id: (prev?.id ?? 0) + 1, mode }));
  };

  const clearStageTimers = () => {
    for (const timer of stageTimersRef.current) clearTimeout(timer);
    stageTimersRef.current = [];
  };

  useEffect(() => clearStageTimers, []);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedHtmlCode(htmlCode), 160);
    return () => clearTimeout(timer);
  }, [htmlCode]);

  const resetWizard = () => {
    clearStageTimers();
    analysisSeqRef.current += 1;
    setStep(1);
    setSourceTab('files');
    setDragging(false);
    setSelectedFiles([]);
    setPreparedBundle(null);
    setAnalyzingBundle(false);
    setHtmlCode('');
    setDebouncedHtmlCode('');
    setLocalHtmlPreview(null);
    setSelectedProjectKey('');
    setTitle('');
    setDescription('');
    setCategory('web-apps');
    setTagsInput('');
    setError(null);
    setNeedsSignInPrompt(false);
    setResult(null);
    setCoverTab('desktop');
    setConfettiBurst(null);
    setPublishStage(0);
    setCopied(false);
    setEmbedCopied(false);
    setShareFeedback(null);
    setJustShared(false);
  };

  const analyzeAndStageFiles = async (
    files: File[],
    options?: { fireMicroConfetti?: boolean; isStale?: () => boolean },
  ) => {
    const seq = ++analysisSeqRef.current;
    const isStale = () => seq !== analysisSeqRef.current || Boolean(options?.isStale?.());

    setSelectedFiles(files);
    setSourceTab('files');
    setPreparedBundle(null);
    setAnalyzingBundle(true);
    setError(null);

    try {
      const prepared = await prepareOptimizedUploadBundle(files);
      if (isStale()) return;

      setPreparedBundle(prepared);
      if (!prepared.ok) {
        setLocalHtmlPreview(null);
        setStep(1);
        if (prepared.blockingErrorKey) {
          setError(t(prepared.blockingErrorKey, prepared.blockingErrorParams));
        }
        return;
      }

      setLocalHtmlPreview(prepared.previewSrcDoc);
      if (!updatingItem) {
        const nextTitle = prepared.inferredTitle || '';
        setTitle(prev => prev || nextTitle);
        if (prepared.inferredDescription) {
          setDescription(prev => prev || prepared.inferredDescription!);
        }
        setCategory(inferHtmlCategoryFromMetadata({ title: nextTitle, description: prepared.inferredDescription }));
      }
      setStep(2);
      if (options?.fireMicroConfetti) {
        fireConfetti('micro');
      }
    } finally {
      if (seq === analysisSeqRef.current) {
        setAnalyzingBundle(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      clearStageTimers();
      analysisSeqRef.current += 1;
      setAnalyzingBundle(false);
      return;
    }
    let cancelled = false;
    setError(null);
    setNeedsSignInPrompt(false);
    setResult(null);
    setCopied(false);
    setEmbedCopied(false);
    setShareFeedback(null);
    setJustShared(false);
    setDragging(false);
    setPublishStage(0);
    setConfettiBurst(null);
    setCoverTab('desktop');

    if (updatingItem) {
      setTitle(updatingItem.title || '');
      setDescription(updatingItem.description || '');
      setCategory(updatingItem.category);
      setTagsInput(updatingItem.tags.join(', '));
      setAllowRemix(updatingItem.allowRemix);
      setSubmitToCommunity(updatingItem.visibility === 'public');
    }

    if (initialFiles && initialFiles.length > 0) {
      void analyzeAndStageFiles(initialFiles, { isStale: () => cancelled });
    } else if (initialHtml && initialHtml.trim()) {
      setStep(1);
      setSourceTab('paste');
      setSelectedFiles([]);
      setPreparedBundle(null);
      setAnalyzingBundle(false);
      setHtmlCode(initialHtml);
      setDebouncedHtmlCode(initialHtml);
      const analysis = normalizePastedHtmlDocument(initialHtml);
      setLocalHtmlPreview(analysis.kind === 'jsx_warning' ? null : analysis.html);
      if (!updatingItem) {
        setTitle(analysis.title || '');
        setDescription(analysis.description || '');
        setTagsInput('');
        setCategory(inferHtmlCategoryFromMetadata({ title: analysis.title, description: analysis.description }));
      }
    } else {
      setStep(1);
      setSourceTab('files');
      setSelectedFiles([]);
      setPreparedBundle(null);
      setAnalyzingBundle(false);
      setHtmlCode('');
      setDebouncedHtmlCode('');
      setLocalHtmlPreview(null);
      if (!updatingItem) {
        setTitle('');
        setDescription('');
        setTagsInput('');
      }
    }

    void htmlCommunityClient.fetchWorkspaceProjects()
      .then(res => {
        if (cancelled) return;
        setProjects(res.projects);
        if (res.projects.length > 0 && !selectedProjectKey) {
          setSelectedProjectKey(`${res.projects[0]!.targetKind}:${res.projects[0]!.targetId}`);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [open, initialFiles, initialHtml, updatingItem]);

  const totalBytes = useMemo(
    () => selectedFiles.reduce((sum, f) => sum + f.size, 0),
    [selectedFiles],
  );

  const selectedProject = useMemo(
    () => projects.find(p => `${p.targetKind}:${p.targetId}` === selectedProjectKey) ?? null,
    [projects, selectedProjectKey],
  );

  const pastedAnalysis = useMemo(
    () => normalizePastedHtmlDocument(debouncedHtmlCode),
    [debouncedHtmlCode],
  );

  const draftPreview = useMemo(() => {
    if (sourceTab === 'paste') {
      return {
        srcDoc: pastedAnalysis.kind !== 'empty' && pastedAnalysis.kind !== 'jsx_warning' ? pastedAnalysis.html : null,
        src: null,
      };
    }
    if (sourceTab === 'project' && selectedProject) {
      return {
        srcDoc: null,
        src: resolveProjectPreviewUrl(selectedProject.targetKind, selectedProject.targetId),
      };
    }
    return { srcDoc: localHtmlPreview, src: null };
  }, [localHtmlPreview, pastedAnalysis, selectedProject, sourceTab]);

  const resultPreview = useMemo(() => {
    if (!result) return { srcDoc: null, src: null };
    const src = result.item.previewUrl || (result.item.deploymentMode !== 'cloud' ? result.item.shareUrl : null) || null;
    if (src) return { srcDoc: null, src };
    if (draftPreview.srcDoc) return { srcDoc: draftPreview.srcDoc, src: null };
    return { srcDoc: null, src: result.item.shareUrl || null };
  }, [draftPreview.srcDoc, result]);

  const sourceSummaryLabel = useMemo(() => {
    if (sourceTab === 'paste') {
      return t('HTML snippet ready');
    }
    if (sourceTab === 'project' && selectedProject) {
      return `${selectedProject.title} (${selectedProject.targetKind})`;
    }
    if (preparedBundle && preparedBundle.ok) {
      if (preparedBundle.keptFileCount === 1) {
        const displayName = preparedBundle.entryFile || selectedFiles[0]?.name || 'index.html';
        return `${displayName} (${formatByteSize(preparedBundle.keptBytes)})`;
      }
      return t('{count} file(s) ready ({size})', {
        count: preparedBundle.keptFileCount,
        size: formatByteSize(preparedBundle.keptBytes),
      });
    }
    if (selectedFiles.length > 0) {
      return selectedFiles.length === 1
        ? `${selectedFiles[0]!.name} (${formatByteSize(totalBytes)})`
        : t('{count} file(s) ready ({size})', { count: selectedFiles.length, size: formatByteSize(totalBytes) });
    }
    return '';
  }, [preparedBundle, selectedFiles, selectedProject, sourceTab, t, totalBytes]);

  const handleFilesArray = async (files: File[]) => {
    if (files.length === 0) return;
    await analyzeAndStageFiles(files, { fireMicroConfetti: true });
  };

  const handleFilesChosen = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    await handleFilesArray(Array.from(list));
  };

  const handleProceedFromPaste = () => {
    if (!htmlCode.trim()) {
      setError(t('Paste your HTML code before publishing.'));
      return;
    }
    const analysis = normalizePastedHtmlDocument(htmlCode);
    if (analysis.kind === 'jsx_warning') {
      setError(t('This looks like React/JSX code. Export it as a standalone .html file or .zip bundle to host directly.'));
      return;
    }
    setError(null);
    setLocalHtmlPreview(analysis.html);
    const nextTitle = title.trim() || analysis.title || '';
    if (nextTitle) setTitle(nextTitle);
    if (analysis.description && !description.trim()) setDescription(analysis.description);
    if (!updatingItem) {
      setCategory(inferHtmlCategoryFromMetadata({ title: nextTitle, description: analysis.description || description }));
    }
    setStep(2);
    fireConfetti('micro');
  };

  const handleSelectProject = (project: { targetKind: 'design' | 'game' | 'motion'; targetId: string; title: string }) => {
    setSelectedProjectKey(`${project.targetKind}:${project.targetId}`);
    setSourceTab('project');
    setLocalHtmlPreview(null);
    setTitle(project.title);
    setCategory(
      inferHtmlCategoryFromMetadata({
        scenario: project.targetKind === 'game' ? 'game' : project.targetKind === 'motion' ? 'motion' : undefined,
        title: project.title,
      }),
    );
    setError(null);
    setStep(2);
    fireConfetti('micro');
  };

  const runDeploy = async (allowLocalFallback: boolean) => {
    clearStageTimers();
    setSubmitting(true);
    setPublishStage(0);
    setError(null);
    setNeedsSignInPrompt(false);

    // Yield one animation frame so the warm Publishing overlay appears at 0ms before file encoding.
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

    try {
      const tags = tagsInput.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const basePayload = {
        ...(updatingItem ? { updateSubmissionId: updatingItem.id } : {}),
        title: title.trim() || undefined,
        description: description.trim() || undefined,
        category,
        tags,
        allowRemix,
        submitToCommunity,
        allowLocalFallback,
      };

      let requestBody: Parameters<typeof htmlCommunityClient.uploadAndDeploy>[0];

      if (sourceTab === 'paste') {
        const analysis = normalizePastedHtmlDocument(htmlCode);
        if (analysis.kind === 'empty') {
          setError(t('Paste your HTML code before publishing.'));
          setSubmitting(false);
          return;
        }
        if (analysis.kind === 'jsx_warning') {
          setError(t('This looks like React/JSX code. Export it as a standalone .html file or .zip bundle to host directly.'));
          setSubmitting(false);
          return;
        }
        requestBody = {
          ...basePayload,
          mode: 'html',
          htmlContent: analysis.html,
        };
      } else if (sourceTab === 'project') {
        const [targetKind, targetId] = selectedProjectKey.split(':');
        if (!targetKind || !targetId) {
          setError(t('Select a project to publish.'));
          setSubmitting(false);
          return;
        }
        requestBody = {
          ...basePayload,
          mode: 'project',
          project: { targetKind: targetKind as 'design' | 'game' | 'motion', targetId },
        };
      } else {
        if (selectedFiles.length === 0) {
          setError(t('Select an HTML file, folder, or ZIP archive first.'));
          setSubmitting(false);
          return;
        }
        const prepared = preparedBundle?.ok
          ? preparedBundle
          : await prepareOptimizedUploadBundle(selectedFiles);
        if (!prepared.ok) {
          setError(
            prepared.blockingErrorKey
              ? t(prepared.blockingErrorKey, prepared.blockingErrorParams)
              : t('Could not publish HTML package.'),
          );
          setSubmitting(false);
          return;
        }
        const packed = await packPreparedBundleForUpload(prepared);
        requestBody = packed.mode === 'files'
          ? {
              ...basePayload,
              mode: 'files',
              files: packed.files,
            }
          : {
              ...basePayload,
              mode: 'zip',
              zipBase64: packed.zipBase64,
            };
      }

      const startedAt = performance.now();
      setPublishStage(1);
      stageTimersRef.current.push(
        setTimeout(() => setPublishStage(prev => Math.max(prev, 2)), 260),
        setTimeout(() => setPublishStage(prev => Math.max(prev, 3)), 620),
      );

      const deployed = await htmlCommunityClient.uploadAndDeploy(requestBody);
      clearStageTimers();

      const prefersReduced =
        typeof window !== 'undefined'
        && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      if (!prefersReduced) {
        const elapsed = performance.now() - startedAt;
        if (elapsed < 320) {
          await new Promise<void>(resolve => {
            const tId = setTimeout(resolve, Math.round(320 - elapsed));
            stageTimersRef.current.push(tId);
          });
        }
        setPublishStage(4);
      } else {
        setPublishStage(4);
      }

      setResult({ item: deployed.item, notice: deployed.notice });
      setShareFeedback(null);
      setJustShared(false);
      setStep(3);
      setCoverTab('desktop');
      fireConfetti('celebrate');
      onUploaded({ item: deployed.item, notice: deployed.notice });
      onNotify?.(t(deployed.notice), 'info');
    } catch (err) {
      if (err instanceof HtmlCommunityApiError && err.code === 'AUTH_REQUIRED') {
        setNeedsSignInPrompt(true);
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : t('Could not publish HTML package.'));
      }
    } finally {
      clearStageTimers();
      setSubmitting(false);
    }
  };

  const qrUrl = result?.item.shareUrl && /^https?:\/\//i.test(result.item.shareUrl)
    ? buildQrDataUrl(result.item.shareUrl)
    : null;

  const fullShareUrl = result?.item.shareUrl
    ? (result.item.shareUrl.startsWith('/') ? `${window.location.origin}${result.item.shareUrl}` : result.item.shareUrl)
    : '';

  const copyShareUrl = async () => {
    if (!fullShareUrl) return;
    await navigator.clipboard.writeText(fullShareUrl).catch(() => {});
    setCopied(true);
    setJustShared(true);
    setShareFeedback(t('Link copied! Paste it in a chat or post to show it off'));
    fireConfetti('share');
    setTimeout(() => setCopied(false), 2200);
  };

  const copyEmbedCode = async () => {
    if (!fullShareUrl || !result) return;
    await navigator.clipboard.writeText(buildHtmlEmbedCode(fullShareUrl, result.item.title)).catch(() => {});
    setEmbedCopied(true);
    setJustShared(true);
    setShareFeedback(t('Embed code copied! Drop it into any blog, doc, or portfolio'));
    fireConfetti('share');
    setTimeout(() => setEmbedCopied(false), 2200);
  };

  const saveQrImage = () => {
    if (!qrUrl || !result) return;
    const anchor = document.createElement('a');
    anchor.href = qrUrl;
    anchor.download = `${(result.item.slug || result.item.id || 'share').replace(/[^a-z0-9_-]/gi, '-')}-qr.png`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setJustShared(true);
    setShareFeedback(t('QR code saved! Ready to drop into chats or slides'));
    fireConfetti('share');
  };

  const nextVersionNum = updatingItem ? (updatingItem.webPublish?.version ?? 1) + 1 : null;
  const shareOnXHref = fullShareUrl && /^https?:\/\//i.test(fullShareUrl) && result
    ? buildShareOnXUrl(fullShareUrl, result.item.title)
    : null;

  if (!open) return null;

  const steps: Array<{ id: UploadStep; label: string }> = [
    { id: 1, label: t('Pick work') },
    { id: 2, label: t('Details & Publish') },
    { id: 3, label: t('Share!') },
  ];

  const milestones = [
    t('Packing your webpage & assets'),
    t('Uploading to OpenDesign Cloud'),
    t('Lighting up your share link'),
    t('Generating cover previews & QR code'),
  ];

  const resultVisual = result ? CATEGORY_VISUAL_META[result.item.category] : CATEGORY_VISUAL_META[category];

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next && !submitting) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="om-design-dialog-backdrop" />
        <Dialog.Popup
          className="om-html-dialog-popup om-html-upload-popup"
          data-step={step}
          aria-label={t('Share Your Creation')}
        >
          <div className="om-html-upload-top">
            <div className="om-html-upload-header">
              <div className="grid min-w-0 gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Dialog.Title className="m-0 text-base font-bold text-text-0">
                    {updatingItem ? t('Update Published Version') : t('Share Your Creation')}
                  </Dialog.Title>
                  <span className="om-html-status-pill" data-tone="success">
                    {updatingItem && nextVersionNum
                      ? t('Keeps live link · v{version}', { version: nextVersionNum })
                      : t('Free cloud hosting')}
                  </span>
                </div>
                <Dialog.Description className="m-0 text-xs text-text-muted">
                  {updatingItem
                    ? t('Replace the bundle or HTML below without changing your live share URL.')
                    : t('Turn any webpage into a shareable link in seconds')}
                </Dialog.Description>
              </div>
              <IconButton
                type="button"
                variant="ghost"
                aria-label={t('Close')}
                disabled={submitting}
                onClick={onClose}
                icon={<RemixIcon name="close-line" size={16} />}
              />
            </div>

            <nav className="om-html-upload-steps" aria-label={t('Upload source')}>
              {steps.map((item, idx) => {
                const state = step > item.id ? 'done' : step === item.id ? 'active' : 'upcoming';
                const lineFilled = step > item.id || (submitting && item.id === 2);
                return (
                  <div key={item.id} className="om-html-upload-step-wrap">
                    <div className="om-html-upload-step" data-state={state}>
                      <span className="om-html-upload-step-num" aria-hidden="true">
                        {state === 'done' ? <RemixIcon name="check-line" size={12} /> : item.id}
                      </span>
                      <span>{item.label}</span>
                    </div>
                    {idx < steps.length - 1 && (
                      <span className="om-html-upload-step-line" aria-hidden="true">
                        <span className="om-html-upload-step-line-fill" data-filled={lineFilled || undefined} />
                      </span>
                    )}
                  </div>
                );
              })}
            </nav>
          </div>

          <div className="om-html-upload-body">
            {submitting ? (
            <div key="publishing" className="om-html-publishing-stage om-html-stage-enter" role="status" aria-live="polite">
              <div className="om-html-publishing-thumb">
                <LiveCoverFrame
                  src={draftPreview.src}
                  srcDoc={draftPreview.srcDoc}
                  title={title.trim() || t('Publishing your creation…')}
                  category={category}
                  variant="mini"
                />
              </div>
              <div className="om-html-publishing-copy">
                <strong className="om-html-publishing-title">
                  {title.trim() || t('Publishing your creation…')}
                </strong>
                <span className="om-html-publishing-status">
                  {publishStage >= 4
                    ? t('Launch complete! Opening your live showcase…')
                    : milestones[Math.min(publishStage, milestones.length - 1)]}
                </span>
              </div>
              <div className="om-html-publishing-bar">
                <div className="om-html-publishing-fill" data-stage={publishStage} />
              </div>
            </div>
          ) : step === 3 && result ? (
            <div key="step-3" className="om-html-celebrate om-html-stage-enter">
              <div className="om-html-celebrate-hero" data-reveal="1">
                <div className="om-html-celebrate-hero-main">
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-celebrate-emblem-btn"
                    aria-label={t('Pop confetti')}
                    onClick={() => fireConfetti('celebrate')}
                  >
                    <RemixIcon name="sparkling-fill" size={20} />
                  </Button>
                  <div className="grid min-w-0 gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="m-0 text-sm font-bold text-text-0">
                        {updatingItem
                          ? t('Updated to v{version}!', { version: result.item.webPublish?.version ?? nextVersionNum ?? 2 })
                          : t('Woohoo! Your page is live')}
                      </h3>
                      {result.item.webPublish?.version && (
                        <span className="om-html-status-pill" data-tone="neutral">
                          v{result.item.webPublish.version}
                        </span>
                      )}
                      <span
                        className="om-html-status-pill shrink-0"
                        data-tone={result.item.moderationStatus === 'pending' ? 'warning' : 'success'}
                      >
                        {result.item.deploymentMode === 'cloud' && (
                          <span className="om-html-live-beacon" aria-hidden="true" />
                        )}
                        {result.item.moderationStatus === 'pending'
                          ? t('Pending community review')
                          : result.item.deploymentMode === 'cloud'
                            ? t('Live on Cloud')
                            : t('Local preview ready')}
                      </span>
                    </div>
                    <span className="truncate text-xs text-text-muted">
                      {updatingItem
                        ? t('Your existing share link now serves the latest version.')
                        : t('Copy your link below and send it to friends — it works right away!')}
                    </span>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-html-warm-soft-btn shrink-0"
                  onClick={() => fireConfetti('celebrate')}
                >
                  <RemixIcon name="sparkling-fill" size={13} />
                  <span>{t('Pop confetti')}</span>
                </Button>
              </div>

              <div className="om-html-celebrate-grid">
                <div className="om-html-cover-showcase" data-reveal="2">
                  <span className="om-html-cover-sheen" aria-hidden="true" />
                  <div className="om-html-cover-tabs" role="tablist" aria-label={t('Live cover preview')}>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-cover-tab"
                      data-active={coverTab === 'desktop' || undefined}
                      onClick={() => setCoverTab('desktop')}
                    >
                      {t('Desktop Cover')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-cover-tab"
                      data-active={coverTab === 'mobile' || undefined}
                      onClick={() => setCoverTab('mobile')}
                    >
                      {t('Mobile View')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-cover-tab"
                      data-active={coverTab === 'card' || undefined}
                      onClick={() => setCoverTab('card')}
                    >
                      {t('Community Card')}
                    </Button>
                  </div>

                  {coverTab === 'desktop' && (
                    <div className="om-html-cover-browser">
                      <div className="om-html-cover-browser-bar">
                        <span className="om-html-cover-browser-dots" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-xs text-text-muted">{fullShareUrl}</span>
                      </div>
                      <div className="om-html-cover-viewport-desktop">
                        <LiveCoverFrame
                          src={resultPreview.src}
                          srcDoc={resultPreview.srcDoc}
                          title={result.item.title}
                          category={result.item.category}
                          variant="desktop"
                        />
                      </div>
                    </div>
                  )}

                  {coverTab === 'mobile' && (
                    <div className="om-html-cover-mobile-stage">
                      <div className="om-html-cover-phone">
                        <span className="om-html-cover-phone-notch" aria-hidden="true" />
                        <div className="om-html-cover-viewport-mobile">
                          <LiveCoverFrame
                            src={resultPreview.src}
                            srcDoc={resultPreview.srcDoc}
                            title={result.item.title}
                            category={result.item.category}
                            variant="mobile"
                          />
                        </div>
                      </div>
                      <span className="text-xs text-text-muted">{t('Mobile preview')}</span>
                    </div>
                  )}

                  {coverTab === 'card' && (
                    <div className="om-html-cover-community-card">
                      <div className="om-html-cover-viewport-card">
                        <LiveCoverFrame
                          src={resultPreview.src}
                          srcDoc={resultPreview.srcDoc}
                          title={result.item.title}
                          category={result.item.category}
                          variant="desktop"
                        />
                      </div>
                      <div className="om-html-cover-card-meta">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="om-html-status-pill" data-tone="neutral">
                            <RemixIcon name={resultVisual.fillIcon} size={12} />
                            <span>{t(resultVisual.label)}</span>
                          </span>
                          <span className="text-xs text-text-muted">{t('Community gallery card preview')}</span>
                        </div>
                        <strong className="truncate text-sm font-bold text-text-0">{result.item.title}</strong>
                        {result.item.description && (
                          <span className="truncate text-xs text-text-muted">{result.item.description}</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <div className="om-html-share-panel" data-reveal="3">
                  <div className="om-html-link-box" data-just-copied={copied || undefined}>
                    <strong className="truncate text-xs font-semibold text-text-0">{result.item.title}</strong>
                    <div className="om-html-link-url-row">
                      <RemixIcon name="link" size={14} />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-text-0" title={fullShareUrl}>
                        {fullShareUrl}
                      </span>
                    </div>
                    <div className="om-html-link-actions">
                      <Button type="button" variant="plain" className="om-html-warm-cta om-html-warm-cta-shimmer" onClick={() => void copyShareUrl()}>
                        <RemixIcon name={copied ? 'check-line' : 'file-copy-line'} size={14} />
                        <span>{t(copied ? 'Copied' : 'Copy link')}</span>
                      </Button>
                      <a
                        href={result.item.shareUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="om-html-warm-soft-btn om-html-link-anchor"
                      >
                        <RemixIcon name="external-link-line" size={14} />
                        <span>{t('Open')}</span>
                      </a>
                    </div>
                    <div className="om-html-share-actions">
                      <Button type="button" size="sm" variant="plain" className="om-html-warm-soft-btn" onClick={() => void copyEmbedCode()}>
                        <RemixIcon name={embedCopied ? 'check-line' : 'code-s-slash-line'} size={14} />
                        <span>{t(embedCopied ? 'Embed copied' : 'Copy embed code')}</span>
                      </Button>
                      {shareOnXHref && (
                        <a
                          href={shareOnXHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="om-html-warm-soft-btn om-html-link-anchor"
                          onClick={() => {
                            setJustShared(true);
                            setShareFeedback(t('Share composer opened — your creation is ready for the spotlight!'));
                            fireConfetti('share');
                          }}
                        >
                          <RemixIcon name="share-forward-line" size={14} />
                          <span>{t('Share on X')}</span>
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="om-html-share-momentum" data-shared={justShared || undefined} role="status" aria-live="polite">
                    <RemixIcon name={justShared ? 'checkbox-circle-fill' : 'fire-line'} size={15} />
                    <span>
                      {shareFeedback || t('Your page is live — share it with friends to collect likes & feedback!')}
                    </span>
                  </div>

                  {qrUrl && (
                    <div className="om-html-qr-card">
                      <img src={qrUrl} alt={t('Share QR code')} width={76} height={76} className="rounded-lg" />
                      <div className="om-html-qr-copy">
                        <div className="grid gap-0.5">
                          <strong className="text-xs text-text-0">{t('Scan on your phone')}</strong>
                          <span className="text-xs text-text-muted">{t('Open right away on mobile or share in chat')}</span>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="plain"
                          className="om-html-warm-soft-btn"
                          onClick={saveQrImage}
                        >
                          <RemixIcon name="download-2-line" size={13} />
                          <span>{t('Save QR')}</span>
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : step === 1 ? (
            <div key="step-1" className="grid min-w-0 grid-cols-1 gap-3 om-html-stage-enter">
              <input
                id={fileInputId}
                ref={fileInputRef}
                type="file"
                accept=".html,.htm,.zip,text/html,application/zip"
                multiple
                hidden
                onChange={e => void handleFilesChosen(e.target.files)}
              />
              <input
                ref={folderInputRef}
                type="file"
                multiple
                hidden
                // @ts-expect-error webkitdirectory is supported by Chromium/Safari for folder selection
                webkitdirectory=""
                onChange={e => void handleFilesChosen(e.target.files)}
              />

              <div
                className="om-html-drop-card"
                data-dragging={dragging || undefined}
                onDragOver={e => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={e => {
                  e.preventDefault();
                  setDragging(false);
                  void extractDroppedFiles(e.dataTransfer).then(files => handleFilesArray(files));
                }}
              >
                <label htmlFor={fileInputId} className="om-html-drop-trigger">
                  <span className="om-html-drop-medallion-wrap" aria-hidden="true">
                    <span className="om-html-drop-medallion">
                      <RemixIcon name="upload-2-line" size={26} />
                    </span>
                  </span>
                  <div className="grid gap-1">
                    <span className="text-sm font-bold text-text-0">
                      {t('Drop your webpage here, or click to pick')}
                    </span>
                    <span className="text-xs text-text-muted">
                      {t('Supports a single .html file, a folder, or a .zip bundle')}
                    </span>
                  </div>
                </label>

                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-warm-cta"
                    disabled={analyzingBundle}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <RemixIcon name="file-code-line" size={15} />
                    <span>{t('Choose File or ZIP')}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-warm-soft-btn"
                    disabled={analyzingBundle}
                    onClick={() => folderInputRef.current?.click()}
                  >
                    <RemixIcon name="folder-open-line" size={15} />
                    <span>{t('Choose Folder')}</span>
                  </Button>
                </div>
              </div>

              {analyzingBundle && (
                <div className="om-html-preflight-bar" role="status" aria-live="polite">
                  <div className="om-html-preflight-opt">
                    <RemixIcon name="sparkling-line" size={14} className="om-html-preflight-opt-icon" />
                    <span>{t('Optimizing bundle & checking references…')}</span>
                  </div>
                </div>
              )}

              <div className="om-html-alt-divider">
                <span>{t('Or start another way')}</span>
              </div>

              <div className="om-html-alt-tabs">
                <Button
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-html-alt-chip"
                  data-active={sourceTab === 'paste' || undefined}
                  onClick={() => {
                    setError(null);
                    setSourceTab(prev => (prev === 'paste' ? 'files' : 'paste'));
                  }}
                >
                  <RemixIcon name="code-s-slash-line" size={14} />
                  <span>{t('Paste HTML')}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-html-alt-chip"
                  data-active={sourceTab === 'project' || undefined}
                  onClick={() => {
                    setError(null);
                    setSourceTab(prev => (prev === 'project' ? 'files' : 'project'));
                  }}
                >
                  <RemixIcon name="apps-2-line" size={14} />
                  <span>{t('My Projects')}</span>
                </Button>
              </div>

              {sourceTab === 'paste' && (
                <div className="om-html-alt-panel">
                  <div className="flex items-center justify-between gap-2">
                    <span className="om-html-field-label">{t('HTML Document')}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setHtmlCode(SAMPLE_HTML);
                        setDebouncedHtmlCode(SAMPLE_HTML);
                        setLocalHtmlPreview(SAMPLE_HTML);
                        if (!updatingItem) {
                          setTitle('Interactive Orbit Card');
                          setDescription('A lightweight interactive HTML widget ready for instant cloud sharing.');
                          setCategory('web-apps');
                        }
                        setError(null);
                      }}
                    >
                      {t('Load sample page')}
                    </Button>
                  </div>
                  <div className="om-html-paste-split">
                    <textarea
                      className="om-html-warm-textarea om-html-paste-editor"
                      rows={4}
                      value={htmlCode}
                      onChange={e => setHtmlCode(e.target.value)}
                      placeholder={t('Paste a full HTML document, fragment, or <svg>…')}
                    />
                    <div className="om-html-paste-preview-pane">
                      <div className="om-html-paste-preview-head">
                        <span className="text-xs font-semibold text-text-0">{t('Live preview')}</span>
                        {pastedAnalysis.wrapped && (
                          <span className="om-html-status-pill" data-tone="success">
                            {t('Auto-wrapped as full HTML')}
                          </span>
                        )}
                      </div>
                      <div className="om-html-paste-preview-stage">
                        {pastedAnalysis.kind === 'empty' ? (
                          <span className="text-xs text-text-muted">{t('Preview appears live as you paste or edit HTML')}</span>
                        ) : pastedAnalysis.kind === 'jsx_warning' ? (
                          <span className="text-xs text-text-muted">{t('Static HTML / SVG preview only')}</span>
                        ) : (
                          <LiveCoverFrame
                            srcDoc={pastedAnalysis.html}
                            title={title.trim() || pastedAnalysis.title || t('Live preview')}
                            category={category}
                            variant="desktop"
                          />
                        )}
                      </div>
                    </div>
                  </div>
                  {pastedAnalysis.kind === 'jsx_warning' && (
                    <div className="om-html-paste-warning" role="status">
                      <RemixIcon name="alert-line" size={14} />
                      <span>{t('This looks like React/JSX code. Export it as a standalone .html file or .zip bundle to host directly.')}</span>
                    </div>
                  )}
                </div>
              )}

              {sourceTab === 'project' && (
                <div className="om-html-alt-panel">
                  {projects.length > 0 ? (
                    <div className="grid gap-2">
                      <span className="om-html-field-label">{t('Pick a project to share right away:')}</span>
                      <div className="om-html-project-list">
                        {projects.map(project => {
                          const key = `${project.targetKind}:${project.targetId}`;
                          return (
                            <Button
                              key={key}
                              type="button"
                              variant="plain"
                              className="om-html-project-chip"
                              data-active={selectedProjectKey === key || undefined}
                              onClick={() => handleSelectProject(project)}
                            >
                              <RemixIcon name="apps-2-line" size={14} />
                              <span className="min-w-0 flex-1 truncate">{project.title}</span>
                              <span className="om-html-project-kind">{project.targetKind}</span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <span className="text-xs text-text-muted">
                      {t('No local projects found yet — drop an HTML file or paste HTML above!')}
                    </span>
                  )}
                </div>
              )}

              {error && (
                <div className="om-html-warm-alert" role="alert">
                  <span>{error}</span>
                </div>
              )}
            </div>
          ) : (
            <div key="step-2" className="grid min-w-0 grid-cols-1 gap-3 om-html-stage-enter">
              <div className="om-html-ready-banner">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="om-html-cover-mini-thumb">
                    <LiveCoverFrame
                      src={draftPreview.src}
                      srcDoc={draftPreview.srcDoc}
                      title={title || sourceSummaryLabel}
                      category={category}
                      variant="mini"
                    />
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="om-html-ready-dot" aria-hidden="true">
                      <RemixIcon name="check-line" size={13} />
                    </span>
                    <span className="min-w-0 truncate text-xs font-semibold text-text-0">
                      {sourceSummaryLabel}
                    </span>
                  </div>
                </div>
                <Button type="button" size="sm" variant="ghost" onClick={() => setStep(1)}>
                  {t('Switch file')}
                </Button>
              </div>

              {sourceTab === 'files' && preparedBundle && preparedBundle.ok && (
                preparedBundle.removedFileCount > 0
                || preparedBundle.missingLocalRefs.length > 0
                || preparedBundle.warnings.length > 0
                || Boolean(preparedBundle.entryFile && !/^index\.html?$/i.test(preparedBundle.entryFile) && preparedBundle.keptFileCount > 1)
              ) && (
                <div className="om-html-preflight-bar">
                  {(preparedBundle.entryFile && !/^index\.html?$/i.test(preparedBundle.entryFile) && preparedBundle.keptFileCount > 1) || preparedBundle.warnings.length > 0 ? (
                    <div className="om-html-preflight-head">
                      {preparedBundle.entryFile && !/^index\.html?$/i.test(preparedBundle.entryFile) && preparedBundle.keptFileCount > 1 && (
                        <span className="om-html-preflight-entry">
                          <RemixIcon name="file-code-line" size={13} />
                          <span>{t('Entry page')}: {preparedBundle.entryFile}</span>
                        </span>
                      )}
                      {preparedBundle.warnings.map(warn => (
                        <span key={warn} className="om-html-preflight-warn">
                          {warn === 'Large bundle (>15 MB) may take slightly longer to upload.'
                            ? t('Large bundle (>15 MB) may take slightly longer to upload.')
                            : warn}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {preparedBundle.removedFileCount > 0 && (
                    <>
                      <div className="om-html-preflight-opt">
                        <RemixIcon name="sparkling-line" size={14} className="om-html-preflight-opt-icon" />
                        <span>
                          {t('Smart package: kept {kept} of {total} files · skipped {removed} unused ({saved} saved)', {
                            kept: preparedBundle.keptFileCount,
                            total: preparedBundle.originalFileCount,
                            removed: preparedBundle.removedFileCount,
                            saved: formatByteSize(preparedBundle.removedBytes),
                          })}
                        </span>
                      </div>
                      <details className="om-html-preflight-details">
                        <summary>{t('View skipped files ({count})', { count: preparedBundle.removedFileCount })}</summary>
                        <ul className="om-html-preflight-list">
                          {preparedBundle.removedFiles.slice(0, 12).map(rel => (
                            <li key={rel} className="om-html-preflight-item" title={rel}>
                              {rel}
                            </li>
                          ))}
                          {preparedBundle.removedFileCount > 12 && (
                            <li className="om-html-preflight-item">
                              {t('+{count} more files', { count: preparedBundle.removedFileCount - 12 })}
                            </li>
                          )}
                        </ul>
                      </details>
                    </>
                  )}

                  {preparedBundle.missingLocalRefs.length > 0 && (
                    <span className="om-html-preflight-warn">
                      {t('Some local files referenced by HTML were not included: {refs}', {
                        refs: preparedBundle.missingLocalRefs.slice(0, 3).join(', '),
                      })}
                    </span>
                  )}
                </div>
              )}
              <label className="om-html-field-group">
                <span className="om-html-field-label">{t('Name your creation')}</span>
                <input
                  className="om-html-warm-input"
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder={t('Give your page a friendly title')}
                />
              </label>

              <div className="om-html-field-group">
                <span className="om-html-field-label">{t('Pick a category')}</span>
                <div className="om-html-cat-grid" role="radiogroup" aria-label={t('Pick a category')}>
                  {HTML_COMMUNITY_CATEGORY_META.map(cat => {
                    const active = category === cat.id;
                    const visual = CATEGORY_VISUAL_META[cat.id];
                    return (
                      <Button
                        key={cat.id}
                        type="button"
                        variant="plain"
                        className="om-html-cat-chip"
                        data-category={cat.id}
                        data-active={active || undefined}
                        aria-pressed={active}
                        onClick={() => setCategory(cat.id)}
                      >
                        <span className="om-html-cat-icon" aria-hidden="true">
                          <RemixIcon name={active ? visual.fillIcon : visual.lineIcon} size={14} />
                        </span>
                        <span className="truncate">{t(cat.label)}</span>
                      </Button>
                    );
                  })}
                </div>
              </div>

              <div className="om-html-share-toggle">
                <label className="flex cursor-pointer items-start gap-2.5 text-xs text-text-0">
                  <Checkbox
                    aria-label={t('Feature in HTML Community')}
                    checked={submitToCommunity}
                    onCheckedChange={v => setSubmitToCommunity(Boolean(v))}
                  />
                  <span className="grid gap-0.5">
                    <strong className="font-semibold text-text-0">{t('Feature in HTML Community')}</strong>
                    <span className="text-text-muted">
                      {t('Your direct link works immediately; public gallery listing appears after a quick review.')}
                    </span>
                  </span>
                </label>
              </div>

              <details className="om-html-upload-more">
                <summary>{t('More options (description, tags, remix)')}</summary>
                <div className="grid gap-3 pt-3">
                  <label className="om-html-field-group">
                    <span className="om-html-field-label">{t('Description')}</span>
                    <input
                      className="om-html-warm-input"
                      value={description}
                      onChange={e => setDescription(e.target.value)}
                      placeholder={t('What does this HTML creation do?')}
                    />
                  </label>
                  <label className="om-html-field-group">
                    <span className="om-html-field-label">{t('Tags (comma separated)')}</span>
                    <input
                      className="om-html-warm-input"
                      value={tagsInput}
                      onChange={e => setTagsInput(e.target.value)}
                      placeholder={t('e.g. dashboard, canvas, visualization')}
                    />
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-text-muted">
                    <Checkbox
                      aria-label={t('Allow others to remix and customize')}
                      checked={allowRemix}
                      onCheckedChange={v => setAllowRemix(Boolean(v))}
                    />
                    <span>{t('Allow community members to clone & customize this creation')}</span>
                  </label>
                </div>
              </details>

              {error && (
                <div className="om-html-warm-alert" role="alert">
                  <span>{error}</span>
                  {needsSignInPrompt && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="plain"
                        className="om-html-warm-cta"
                        onClick={() => void startDirectAccountSignIn('html_community_publish')}
                      >
                        {t('Sign in to Cloud')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="plain"
                        className="om-html-warm-soft-btn"
                        onClick={() => void runDeploy(true)}
                      >
                        {t('Save local preview')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

            </div>
          )}
          </div>

          {!submitting && ((step === 3 && Boolean(result)) || step === 2 || (step === 1 && sourceTab === 'paste')) && (
            <div className="om-html-upload-footer">
              {step === 3 && result ? (
                <>
                  <Button type="button" size="sm" variant="ghost" onClick={resetWizard}>
                    <RemixIcon name="upload-2-line" size={14} />
                    <span>{t('Share another')}</span>
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        onClose();
                        onOpenProfile();
                      }}
                    >
                      <RemixIcon name="user-3-line" size={14} />
                      <span>{t('View in My Profile')}</span>
                    </Button>
                    <Button type="button" variant="plain" className="om-html-warm-cta" onClick={onClose}>
                      {t('Done')}
                    </Button>
                  </div>
                </>
              ) : step === 2 ? (
                <>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setStep(1)}>
                    <RemixIcon name="arrow-left-line" size={14} />
                    <span>{t('Back')}</span>
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    {!signedIn && (
                      <Button
                        type="button"
                        variant="plain"
                        className="om-html-warm-soft-btn"
                        onClick={() => void runDeploy(true)}
                      >
                        {t('Save local preview')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="plain"
                      className="om-html-warm-cta om-html-warm-cta-shimmer"
                      onClick={() => void runDeploy(false)}
                    >
                      <RemixIcon name="sparkling-fill" size={15} />
                      <span>{updatingItem ? t('Publish New Version') : t('Publish & Get Link')}</span>
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setSourceTab('files')}>
                    <RemixIcon name="arrow-left-line" size={14} />
                    <span>{t('Back')}</span>
                  </Button>
                  <Button type="button" variant="plain" className="om-html-warm-cta" onClick={handleProceedFromPaste}>
                    <span>{t('Continue to Publish')}</span>
                    <RemixIcon name="arrow-right-line" size={14} />
                  </Button>
                </>
              )}
            </div>
          )}
        </Dialog.Popup>
        <ConfettiCannon burst={confettiBurst} />
      </Dialog.Portal>
    </Dialog.Root>
  );
}
