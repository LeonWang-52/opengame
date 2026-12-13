import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import qrcode from 'qrcode-generator';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  HTML_COMMUNITY_CATEGORY_META,
  HTML_PROFILE_COVER_PRESETS,
  type HtmlCommunityCategory,
  type HtmlCommunityItem,
  type HtmlProfileCoverPreset,
  type HtmlUserProfile,
  type HtmlUserProfileResponse,
} from '../../../../shared/html-community';
import { Menu, MenuItem, MenuSeparator } from '../../components/ui/Menu';
import { Skeleton } from '../../components/ui/Skeleton';
import '../../design/design.css';
import { ScaledPreviewThumb } from '../../design/ScaledPreviewThumb';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { startDirectAccountSignIn } from '../directSignIn';
import { HtmlCommunityDetailModal } from '../html-community/HtmlCommunityDetailModal';
import { HtmlCommunityUploadDialog } from '../html-community/HtmlCommunityUploadDialog';
import { HtmlItemThumb, isLocalHtmlPreviewUrl, resolveHtmlCoverSrc } from '../html-community/HtmlItemThumb';
import { htmlCommunityClient } from '../html-community/htmlCommunityClient';
import { buildHtmlEmbedCode, buildShareOnXUrl } from '../html-community/htmlDropIngestion';
import {
  avatarToneFor,
  CATEGORY_VISUAL_META,
  CreatorAvatar,
  formatCompactMetric,
  formatRelativeTime,
} from '../html-community/htmlCommunityVisuals';
import '../html-community/htmlCommunity.css';
import './profile.css';

export type ProfileTabId = 'links' | 'saved' | 'following';
type LinkFilter = 'all' | 'cloud' | 'pending' | 'approved' | 'local';

const MAX_CLIENT_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i;
const PROFILE_SKELETON_COUNT = 6;

function ProfileCardSkeleton() {
  return (
    <article className="om-profile-card-skeleton" aria-hidden="true">
      <Skeleton className="om-profile-skeleton-thumb" />
      <div className="om-profile-skeleton-body">
        <Skeleton className="om-profile-skeleton-title" />
        <Skeleton className="om-profile-skeleton-desc" />
        <Skeleton className="om-profile-skeleton-desc-short" />
        <div className="om-profile-skeleton-actions">
          <Skeleton className="om-profile-skeleton-btn" />
          <Skeleton className="om-profile-skeleton-btn" />
        </div>
      </div>
    </article>
  );
}

const COVER_PRESET_LABELS: Record<HtmlProfileCoverPreset, string> = {
  aurora: 'Aurora',
  cosmos: 'Cosmos',
  sunset: 'Sunset',
  emerald: 'Emerald',
  prism: 'Prism',
};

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

function moderationTone(status: HtmlCommunityItem['moderationStatus']): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'approved' || status === 'featured') return 'success';
  if (status === 'pending') return 'warning';
  if (status === 'rejected') return 'danger';
  return 'neutral';
}

function moderationIcon(status: HtmlCommunityItem['moderationStatus']): string {
  if (status === 'approved' || status === 'featured') return 'sparkling-fill';
  if (status === 'pending') return 'time-fill';
  if (status === 'rejected') return 'alert-fill';
  return 'link';
}

function moderationLabel(status: HtmlCommunityItem['moderationStatus'], t: (k: string) => string): string {
  if (status === 'featured') return t('Featured in Community');
  if (status === 'approved') return t('In Community');
  if (status === 'pending') return t('Pending review');
  if (status === 'rejected') return t('Not approved');
  return t('Link only');
}

function formatStageHost(url: string): string {
  try {
    if (url.startsWith('/')) return 'localhost';
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function readImageAsBase64(file: File): Promise<{ dataBase64: string; mime: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (!result || commaIdx < 0) {
        reject(new Error('Could not read image file.'));
        return;
      }
      resolve({
        dataBase64: result.slice(commaIdx + 1),
        mime: file.type || 'image/png',
      });
    };
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
}

function PublicationStage({
  item,
  fullShareUrl,
  t,
}: {
  item: HtmlCommunityItem;
  fullShareUrl: string;
  t: (key: string) => string;
}) {
  const [coverFailed, setCoverFailed] = useState(false);
  const coverSrc = resolveHtmlCoverSrc(item);
  const previewIsLocal = isLocalHtmlPreviewUrl(item.previewUrl);
  const catMeta = CATEGORY_VISUAL_META[item.category];

  useEffect(() => {
    setCoverFailed(false);
  }, [coverSrc]);

  return (
    <div className="om-profile-card-stage" data-category={item.category}>
      {coverSrc && !coverFailed ? (
        <img
          src={coverSrc}
          alt={item.title}
          loading="lazy"
          className="om-profile-card-cover-img"
          onError={() => setCoverFailed(true)}
        />
      ) : previewIsLocal ? (
        <ScaledPreviewThumb src={item.previewUrl!} title={item.title} brandedFallback playOnHover />
      ) : (
        <div className="om-profile-stage-art" data-category={item.category}>
          <div className="om-profile-stage-chrome" aria-hidden="true">
            <span className="om-profile-stage-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="om-profile-stage-domain">{fullShareUrl ? formatStageHost(fullShareUrl) : 'open-design.app'}</span>
          </div>
          <div className="om-profile-stage-canvas">
            <div className="om-profile-stage-wire" aria-hidden="true">
              <span className="om-profile-wire-bar" />
              <span className="om-profile-wire-bar-short" />
            </div>
            <div className="om-profile-stage-center">
              <span className="om-profile-stage-emblem" data-category={item.category}>
                <RemixIcon name={catMeta.fillIcon} size={22} />
              </span>
              <span className="om-profile-stage-title">{item.title}</span>
              <span className="om-profile-stage-sub">{t(catMeta.label)}</span>
            </div>
          </div>
        </div>
      )}

      <div className="om-profile-card-stage-badges">
        <span className="om-html-status-pill" data-tone={item.deploymentMode === 'cloud' ? 'success' : 'neutral'}>
          <RemixIcon name={item.deploymentMode === 'cloud' ? 'global-fill' : 'computer-fill'} size={11} />
          <span>{item.deploymentMode === 'cloud' ? t('Cloud Link') : t('Local Preview')}</span>
        </span>
        {item.webPublish?.version && (
          <span className="om-html-status-pill" data-tone="neutral">
            <span>v{item.webPublish.version}</span>
          </span>
        )}
        <span className="om-html-status-pill" data-tone={moderationTone(item.moderationStatus)}>
          <RemixIcon name={moderationIcon(item.moderationStatus)} size={11} />
          <span>{moderationLabel(item.moderationStatus, t)}</span>
        </span>
      </div>

      <span className="om-profile-card-open-cue">
        <RemixIcon name="external-link-line" size={13} />
        <span>{t('Open')}</span>
      </span>
    </div>
  );
}

export function ProfilePage({
  initialTab,
  onTabChange,
  onOpenHtmlCommunity,
  onRemixItem,
  onNotify,
}: {
  initialTab?: ProfileTabId | null;
  onTabChange?: (tab: ProfileTabId) => void;
  onOpenHtmlCommunity: () => void;
  onRemixItem: (item: HtmlCommunityItem) => void;
  onNotify?: (message: string, variant?: 'info' | 'error') => void;
}) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<ProfileTabId>(initialTab ?? 'links');
  const [linkFilter, setLinkFilter] = useState<LinkFilter>('all');
  const [data, setData] = useState<HtmlUserProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [displayName, setDisplayName] = useState('');
  const [handle, setHandle] = useState('');
  const [bio, setBio] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [updatingItem, setUpdatingItem] = useState<HtmlCommunityItem | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [qrItem, setQrItem] = useState<{ title: string; url: string; qrUrl: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [mediaBusy, setMediaBusy] = useState<'avatar' | 'cover' | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);

  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const coverInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const res = await htmlCommunityClient.fetchProfile();
      setData(res);
      setDisplayName(res.profile.displayName);
      setHandle(res.profile.handle);
      setBio(res.profile.bio);
      setAvatarFailed(false);
      setCoverFailed(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const selectTab = (next: ProfileTabId) => {
    setTab(next);
    onTabChange?.(next);
  };

  const saveProfileFields = async (patch: {
    displayName?: string;
    handle?: string;
    bio?: string;
    avatarUrl?: string | null;
    coverUrl?: string | null;
    coverPreset?: HtmlProfileCoverPreset;
  }, notifyText?: string) => {
    const prevProfile = data?.profile;
    setData(prev => (prev ? { ...prev, profile: { ...prev.profile, ...patch } } : prev));
    if (patch.coverUrl !== undefined) setCoverFailed(false);
    if (patch.avatarUrl !== undefined) setAvatarFailed(false);
    try {
      const res = await htmlCommunityClient.updateProfile(patch);
      setData(prev => {
        if (!prev) return prev;
        const mergedProfile: HtmlUserProfile = {
          ...prev.profile,
          ...res.profile,
          ...(patch.coverPreset !== undefined && !res.profile.coverPreset ? { coverPreset: patch.coverPreset } : {}),
          ...(patch.coverUrl !== undefined && !('coverUrl' in res.profile) ? { coverUrl: patch.coverUrl } : {}),
        };
        return { ...prev, profile: mergedProfile };
      });
      onNotify?.(notifyText ?? t('Profile updated'), 'info');
    } catch (err) {
      if (prevProfile) {
        setData(prev => (prev ? { ...prev, profile: prevProfile } : prev));
      }
      onNotify?.(err instanceof Error ? err.message : t('Failed to update profile'), 'error');
    }
  };

  const handleMediaUpload = async (kind: 'avatar' | 'cover', event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!ALLOWED_IMAGE_MIME_RE.test(file.type) || file.size > MAX_CLIENT_IMAGE_BYTES) {
      onNotify?.(t('Image must be PNG, JPEG, WebP, or GIF under 4 MB.'), 'error');
      return;
    }
    setMediaBusy(kind);
    try {
      const payload = await readImageAsBase64(file);
      const res = await htmlCommunityClient.uploadProfileMedia({ kind, ...payload });
      setData(prev => (prev ? { ...prev, profile: res.profile } : prev));
      if (kind === 'avatar') setAvatarFailed(false);
      else setCoverFailed(false);
      onNotify?.(t(kind === 'avatar' ? 'Avatar updated' : 'Cover updated'), 'info');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : t('Image must be PNG, JPEG, WebP, or GIF under 4 MB.'), 'error');
    } finally {
      setMediaBusy(null);
    }
  };

  const savedAndLikedItems = useMemo(() => {
    const merged = [...(data?.savedItems ?? []), ...(data?.likedItems ?? [])];
    return merged.filter((item, index, arr) => arr.findIndex(x => x.id === item.id) === index);
  }, [data?.likedItems, data?.savedItems]);

  const filteredPublications = useMemo(() => {
    const list = data?.publications ?? [];
    if (linkFilter === 'all') return list;
    if (linkFilter === 'cloud') return list.filter(p => p.deploymentMode === 'cloud' && p.webPublish?.status !== 'stopped');
    if (linkFilter === 'pending') return list.filter(p => p.moderationStatus === 'pending');
    if (linkFilter === 'approved') return list.filter(p => p.moderationStatus === 'approved' || p.moderationStatus === 'featured');
    if (linkFilter === 'local') return list.filter(p => p.deploymentMode === 'local_preview');
    return list;
  }, [data?.publications, linkFilter]);

  const coverPickCandidates = useMemo(() => {
    const out: Array<{ id: string; title: string; src: string }> = [];
    const seen = new Set<string>();
    for (const item of data?.publications ?? []) {
      const src = resolveHtmlCoverSrc(item);
      if (!src || seen.has(src)) continue;
      seen.add(src);
      out.push({ id: item.id, title: item.title, src });
      if (out.length >= 3) break;
    }
    return out;
  }, [data?.publications]);

  const copyShareUrl = async (rawUrl: string | undefined, keyId: string) => {
    if (!rawUrl) return;
    const full = rawUrl.startsWith('/') ? `${window.location.origin}${rawUrl}` : rawUrl;
    await navigator.clipboard.writeText(full).catch(() => {});
    setCopiedId(keyId);
    setTimeout(() => setCopiedId(prev => (prev === keyId ? null : prev)), 2000);
    onNotify?.(t('Share link copied'), 'info');
  };

  const handleSubmitCommunity = async (item: HtmlCommunityItem) => {
    setBusyId(item.id);
    try {
      await htmlCommunityClient.submitExisting({
        submissionId: item.id.startsWith('sub-') ? item.id : undefined,
        targetKind: item.webPublish?.targetKind,
        targetId: item.webPublish?.targetId,
        title: item.title,
        category: item.category,
        tags: item.tags,
      });
      await loadProfile();
      onNotify?.(t('Submitted to HTML Community for review.'), 'info');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : t('Could not submit to community.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleWithdraw = async (item: HtmlCommunityItem) => {
    setBusyId(item.id);
    try {
      await htmlCommunityClient.withdrawSubmission(item.id);
      await loadProfile();
      onNotify?.(t('Withdrawn from public community feed.'), 'info');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpgradeCloud = async (item: HtmlCommunityItem) => {
    setBusyId(item.id);
    try {
      await htmlCommunityClient.upgradeToCloud(item.id);
      await loadProfile();
      onNotify?.(t('Deployed to OpenDesign Cloud.'), 'info');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : t('Sign in to deploy to Cloud.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: HtmlCommunityItem) => {
    setBusyId(item.id);
    try {
      await htmlCommunityClient.deleteSubmission(item.id, true);
      await loadProfile();
      onNotify?.(t('Publication removed'), 'info');
    } finally {
      setBusyId(null);
    }
  };

  const handleUnfollow = async (patch: { category?: HtmlCommunityCategory; topic?: string; authorId?: string; resetRecommendations?: boolean }) => {
    const res = await htmlCommunityClient.updateFollows({ ...patch, on: false });
    setData(prev => (prev ? { ...prev, profile: { ...prev.profile, follows: res.follows } } : prev));
    if (patch.resetRecommendations) {
      onNotify?.(t('Recommendation history reset'), 'info');
    }
  };

  const effectiveAvatarUrl = data?.profile.avatarUrl || data?.account.avatarUrl || null;
  const effectiveCoverUrl = data?.profile.coverUrl || null;
  const coverPreset: HtmlProfileCoverPreset = data?.profile.coverPreset ?? 'aurora';
  const avatarTone = avatarToneFor(data?.profile.viewerId || displayName || 'creator');

  return (
    <div className="om-profile-shell">
      <div className="om-profile-backdrop" aria-hidden="true" />
      <input
        ref={avatarInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={e => void handleMediaUpload('avatar', e)}
      />
      <input
        ref={coverInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={e => void handleMediaUpload('cover', e)}
      />

      <div className="om-profile-page">
        <section className="om-profile-hero" aria-label={t('Creator Profile')}>
          <div className="om-profile-cover" data-preset={coverPreset}>
            {effectiveCoverUrl && !coverFailed ? (
              <img
                src={effectiveCoverUrl}
                alt=""
                className="om-profile-cover-img"
                onError={() => setCoverFailed(true)}
              />
            ) : (
              <div className="om-profile-cover-mesh" aria-hidden="true">
                <svg
                  className="om-profile-cover-svg"
                  viewBox="0 0 1200 220"
                  preserveAspectRatio="xMidYMid slice"
                  aria-hidden="true"
                >
                  <g fill="none" stroke="var(--motion-yearend-arcade-white)" strokeOpacity="0.16" strokeWidth="1">
                    <path d="M 0 185 Q 600 95 1200 185" />
                    <path d="M 90 220 Q 600 122 1110 220" />
                    <path d="M 220 220 Q 600 148 980 220" />
                    <line x1="600" y1="108" x2="600" y2="220" />
                    <line x1="600" y1="108" x2="220" y2="220" />
                    <line x1="600" y1="108" x2="980" y2="220" />
                    <line x1="600" y1="108" x2="410" y2="220" />
                    <line x1="600" y1="108" x2="790" y2="220" />
                  </g>
                  <g fill="none" stroke="var(--motion-yearend-arcade-orchid-bright)" strokeOpacity="0.24" strokeWidth="1.2">
                    <circle cx="960" cy="72" r="54" />
                    <circle cx="960" cy="72" r="96" strokeOpacity="0.12" />
                    <circle cx="240" cy="148" r="78" strokeOpacity="0.12" />
                  </g>
                  <g fill="var(--motion-yearend-arcade-white)">
                    <circle cx="142" cy="46" r="1.6" fillOpacity="0.7" />
                    <circle cx="268" cy="88" r="1.1" fillOpacity="0.45" />
                    <circle cx="384" cy="36" r="1.4" fillOpacity="0.6" />
                    <circle cx="512" cy="64" r="1" fillOpacity="0.4" />
                    <circle cx="718" cy="44" r="1.5" fillOpacity="0.65" />
                    <circle cx="846" cy="96" r="1.1" fillOpacity="0.45" />
                    <circle cx="960" cy="72" r="2.2" fillOpacity="0.85" />
                    <circle cx="1074" cy="48" r="1.4" fillOpacity="0.6" />
                    <circle cx="1132" cy="112" r="1.2" fillOpacity="0.5" />
                  </g>
                </svg>
                <span className="om-profile-cover-orb-a" />
                <span className="om-profile-cover-orb-b" />
                <span className="om-profile-cover-orb-c" />
              </div>
            )}

            <div className="om-profile-cover-actions">
              <Menu
                align="end"
                aria-label={t('Customize cover')}
                trigger={
                  <Button type="button" size="sm" variant="plain" className="om-profile-cover-btn" disabled={mediaBusy === 'cover'}>
                    <RemixIcon name="palette-fill" size={13} />
                    <span>{t('Customize cover')}</span>
                  </Button>
                }
              >
                <MenuItem
                  icon={<RemixIcon name="image-line" size={14} />}
                  onClick={() => coverInputRef.current?.click()}
                >
                  {t('Upload cover image')}
                </MenuItem>
                <MenuSeparator />
                {HTML_PROFILE_COVER_PRESETS.map(preset => (
                  <MenuItem
                    key={preset}
                    icon={<span className="om-profile-preset-swatch" data-preset={preset} aria-hidden="true" />}
                    onClick={() => void saveProfileFields({ coverPreset: preset, coverUrl: null }, t('Cover updated'))}
                  >
                    <span className="flex items-center justify-between gap-3">
                      <span>{t(COVER_PRESET_LABELS[preset])}</span>
                      {!effectiveCoverUrl && coverPreset === preset && (
                        <RemixIcon name="check-line" size={14} />
                      )}
                    </span>
                  </MenuItem>
                ))}
                {coverPickCandidates.length > 0 && (
                  <>
                    <MenuSeparator />
                    {coverPickCandidates.map(candidate => (
                      <MenuItem
                        key={candidate.id}
                        icon={<RemixIcon name={effectiveCoverUrl === candidate.src ? 'check-line' : 'image-fill'} size={14} />}
                        onClick={() => void saveProfileFields({ coverUrl: candidate.src }, t('Cover updated'))}
                      >
                        {t('Use cover: {title}', { title: candidate.title })}
                      </MenuItem>
                    ))}
                  </>
                )}
                {effectiveCoverUrl && (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      icon={<RemixIcon name="refresh-line" size={14} />}
                      onClick={() => void saveProfileFields({ coverUrl: null, coverPreset: 'aurora' }, t('Cover updated'))}
                    >
                      {t('Reset cover')}
                    </MenuItem>
                  </>
                )}
              </Menu>
            </div>
          </div>

          <div className="om-profile-hero-body">
            <div className="om-profile-hero-top">
              <div className="om-profile-identity">
                <Menu
                  align="start"
                  aria-label={t('Upload avatar')}
                  trigger={
                    <Button
                      type="button"
                      variant="plain"
                      className="om-profile-avatar-btn"
                      aria-label={t('Upload avatar')}
                      disabled={mediaBusy === 'avatar'}
                    >
                      <div className="om-profile-avatar-wrap">
                        <div className="om-profile-avatar" data-tone={avatarTone}>
                          {effectiveAvatarUrl && !avatarFailed ? (
                            <img
                              src={effectiveAvatarUrl}
                              alt={displayName || t('Creator Profile')}
                              className="om-profile-avatar-img"
                              referrerPolicy="no-referrer"
                              onError={() => setAvatarFailed(true)}
                            />
                          ) : (
                            <CreatorAvatar
                              authorId={data?.profile.viewerId || displayName || 'creator'}
                              authorName={displayName || data?.account.name || 'Creator'}
                              size="lg"
                            />
                          )}
                        </div>
                        <span className="om-profile-avatar-cam" aria-hidden="true">
                          <RemixIcon name="camera-fill" size={12} />
                        </span>
                        {data?.account.signedIn && <span className="om-profile-avatar-dot" aria-hidden="true" />}
                      </div>
                    </Button>
                  }
                >
                  <MenuItem
                    icon={<RemixIcon name="image-line" size={14} />}
                    onClick={() => avatarInputRef.current?.click()}
                  >
                    {t('Upload avatar')}
                  </MenuItem>
                  {data?.profile.avatarUrl && (
                    <MenuItem
                      icon={<RemixIcon name="refresh-line" size={14} />}
                      onClick={() => void saveProfileFields({ avatarUrl: null }, t('Avatar updated'))}
                    >
                      {t('Remove custom avatar')}
                    </MenuItem>
                  )}
                </Menu>

                <div className="om-profile-meta">
                  <div className="om-profile-name-row">
                    <input
                      className="om-profile-inline-input om-profile-name-input"
                      aria-label={t('Display name')}
                      size={Math.max(4, Math.min(28, displayName.length + 1))}
                      value={displayName}
                      onChange={e => setDisplayName(e.target.value)}
                      onBlur={() => {
                        if (data && displayName.trim() && displayName.trim() !== data.profile.displayName) {
                          void saveProfileFields({ displayName: displayName.trim() });
                        }
                      }}
                      onKeyDown={e => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); }}
                    />

                    {data?.account.signedIn ? (
                      <span className="om-html-status-pill" data-tone="success">
                        <RemixIcon name="shield-check-fill" size={12} />
                        <span>{data.account.plan ? `${t('Signed in')} · ${data.account.plan}` : t('Signed in')}</span>
                      </span>
                    ) : (
                      <Button type="button" size="md" variant="plain" className="om-profile-action-btn" onClick={() => void startDirectAccountSignIn('profile_signin')}>
                        {t('Sign in for Cloud Share')}
                      </Button>
                    )}
                  </div>

                  <input
                    className="om-profile-inline-input om-profile-handle-input"
                    aria-label={t('Handle')}
                    size={Math.max(4, Math.min(26, handle.length + 1))}
                    value={handle}
                    onChange={e => setHandle(e.target.value)}
                    onBlur={() => {
                      if (data && handle.trim() && handle.trim() !== data.profile.handle) {
                        void saveProfileFields({ handle: handle.trim() });
                      }
                    }}
                    onKeyDown={e => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); }}
                  />

                  <textarea
                    rows={1}
                    className="om-profile-inline-input om-profile-bio-input resize-none"
                    aria-label={t('Bio')}
                    value={bio}
                    onChange={e => setBio(e.target.value)}
                    onBlur={() => {
                      if (data && bio.trim() !== data.profile.bio) {
                        void saveProfileFields({ bio: bio.trim() });
                      }
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        (e.currentTarget as HTMLTextAreaElement).blur();
                      }
                    }}
                  />
                </div>
              </div>

              <div className="om-profile-hero-actions">
                <Button
                  type="button"
                  size="lg"
                  variant="primary"
                  onClick={() => {
                    setUpdatingItem(null);
                    setUploadOpen(true);
                  }}
                >
                  <RemixIcon name="upload-2-fill" size={15} />
                  <span>{t('Upload & Publish HTML')}</span>
                  <span className="om-html-free-badge">{t('FREE')}</span>
                </Button>
                <Button type="button" size="lg" variant="plain" className="om-profile-tonal-btn" onClick={onOpenHtmlCommunity}>
                  <RemixIcon name="apps-2-fill" size={15} />
                  <span>{t('Community', undefined, 'home nav')}</span>
                </Button>
              </div>
            </div>

            <div className="om-profile-metrics" aria-label={t('Publishing Metrics')}>
              <div className="om-profile-metric-card" data-tone="cyan">
                <span className="om-profile-metric-icon" data-tone="cyan">
                  <RemixIcon name="global-fill" size={16} />
                </span>
                <div className="om-profile-metric-copy">
                  <span className="om-profile-metric-value">
                    {loading && !data ? <Skeleton className="om-profile-metric-skeleton" /> : formatCompactMetric(data?.metrics.publishedCount ?? 0)}
                  </span>
                  <span className="om-profile-metric-label">{t('Published Links')}</span>
                </div>
              </div>

              <div className="om-profile-metric-card" data-tone="emerald">
                <span className="om-profile-metric-icon" data-tone="emerald">
                  <RemixIcon name="sparkling-fill" size={16} />
                </span>
                <div className="om-profile-metric-copy">
                  <span className="om-profile-metric-value">
                    {loading && !data ? <Skeleton className="om-profile-metric-skeleton" /> : formatCompactMetric(data?.metrics.approvedCommunityCount ?? 0)}
                  </span>
                  <span className="om-profile-metric-label">{t('In Community')}</span>
                </div>
              </div>

              <div className="om-profile-metric-card" data-tone="violet">
                <span className="om-profile-metric-icon" data-tone="violet">
                  <RemixIcon name="eye-fill" size={16} />
                </span>
                <div className="om-profile-metric-copy">
                  <span className="om-profile-metric-value">
                    {loading && !data ? <Skeleton className="om-profile-metric-skeleton" /> : formatCompactMetric(data?.metrics.totalViews ?? 0)}
                  </span>
                  <span className="om-profile-metric-label">{t('Total Views & Plays')}</span>
                </div>
              </div>

              <div className="om-profile-metric-card" data-tone="amber">
                <span className="om-profile-metric-icon" data-tone="amber">
                  <RemixIcon name="thumb-up-fill" size={16} />
                </span>
                <div className="om-profile-metric-copy">
                  <span className="om-profile-metric-value">
                    {loading && !data
                      ? <Skeleton className="om-profile-metric-skeleton" />
                      : formatCompactMetric((data?.metrics.totalLikes ?? 0) + (data?.metrics.totalRemixes ?? 0))}
                  </span>
                  <span className="om-profile-metric-label">{t('Likes & Remixes')}</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div className="om-profile-toolbar">
          <div className="om-profile-tabs" role="tablist">
            <Button
              type="button"
              variant="plain"
              className="om-profile-tab"
              data-active={tab === 'links' || undefined}
              onClick={() => selectTab('links')}
            >
              <RemixIcon name="global-line" size={14} />
              <span>{t('Published & Shared Links')} ({data?.publications.length ?? 0})</span>
            </Button>
            <Button
              type="button"
              variant="plain"
              className="om-profile-tab"
              data-active={tab === 'saved' || undefined}
              onClick={() => selectTab('saved')}
            >
              <RemixIcon name="bookmark-line" size={14} />
              <span>{t('Saved & Liked')} ({savedAndLikedItems.length})</span>
            </Button>
            <Button
              type="button"
              variant="plain"
              className="om-profile-tab"
              data-active={tab === 'following' || undefined}
              onClick={() => selectTab('following')}
            >
              <RemixIcon name="sparkling-line" size={14} />
              <span>{t('Following & Interests')}</span>
            </Button>
          </div>

          {tab === 'links' && (
            <div className="om-profile-filters" role="tablist">
              {([
                ['all', 'All'],
                ['cloud', 'Live Cloud'],
                ['pending', 'Pending'],
                ['approved', 'In Community'],
                ['local', 'Local Preview'],
              ] as const).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  variant="plain"
                  className="om-profile-filter-chip"
                  data-active={linkFilter === key || undefined}
                  onClick={() => setLinkFilter(key)}
                >
                  {t(label)}
                </Button>
              ))}
            </div>
          )}
        </div>

        {loading ? (
          <div
            className="om-profile-showcase-grid"
            role="status"
            aria-busy="true"
            aria-label={t('Loading your profile…')}
          >
            {Array.from({ length: PROFILE_SKELETON_COUNT }, (_, idx) => (
              <ProfileCardSkeleton key={`profile-sk-${idx}`} />
            ))}
          </div>
        ) : tab === 'links' ? (
          filteredPublications.length === 0 ? (
            <div className="om-profile-empty-card">
              <span className="om-profile-stage-emblem" data-category="web-apps">
                <RemixIcon name="global-fill" size={20} />
              </span>
              <div className="grid gap-1">
                <strong className="text-sm text-text-0">{t('No published links yet')}</strong>
                <span className="text-xs text-text-muted">
                  {t('Upload an HTML file, ZIP bundle, or Studio project to publish a shareable cloud link.')}
                </span>
              </div>
              <Button
                type="button"
                size="lg"
                variant="primary"
                onClick={() => {
                  setUpdatingItem(null);
                  setUploadOpen(true);
                }}
              >
                <RemixIcon name="upload-2-fill" size={15} />
                <span>{t('Upload & Publish HTML')}</span>
              </Button>
            </div>
          ) : (
            <div className="om-profile-showcase-grid">
              {filteredPublications.map(item => {
                const rawHref = item.shareUrl || item.previewUrl || '';
                const fullShareUrl = rawHref.startsWith('/') ? `${window.location.origin}${rawHref}` : rawHref;
                const qrUrl = /^https?:\/\//i.test(fullShareUrl) ? buildQrDataUrl(fullShareUrl) : null;
                const isBusy = busyId === item.id;
                const canSubmit = item.moderationStatus === 'none' || item.moderationStatus === 'rejected';
                const canWithdraw = item.moderationStatus === 'pending' || item.moderationStatus === 'approved' || item.moderationStatus === 'featured';
                const catMeta = CATEGORY_VISUAL_META[item.category];
                const relDate = formatRelativeTime(item.updatedAt, locale);

                const cardBody = (
                  <div className="om-profile-card-body">
                    <div className="om-profile-link-title-row">
                      <h3 className="om-profile-card-title" title={item.title}>{item.title}</h3>
                      <span className="om-profile-cat-chip" data-category={item.category}>
                        <RemixIcon name={catMeta.fillIcon} size={11} />
                        <span>{t(catMeta.label)}</span>
                      </span>
                    </div>

                    {item.description && (
                      <p className="om-profile-card-desc">{item.description}</p>
                    )}

                    {item.moderationReason && (
                      <span className="text-xs text-text-muted">{t('Review note: {reason}', { reason: item.moderationReason })}</span>
                    )}

                    <div className="om-profile-link-url-row">
                      <span className="om-profile-link-icon">
                        <RemixIcon name="link" size={12} />
                      </span>
                      <span className="om-profile-link-url" title={fullShareUrl}>{fullShareUrl}</span>
                      {relDate && <span className="om-profile-link-date">{relDate}</span>}
                    </div>
                  </div>
                );

                return (
                  <article key={item.id} className="om-profile-link-card">
                    {fullShareUrl ? (
                      <a
                        href={fullShareUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="om-profile-card-main"
                        aria-label={`${t('Open')} ${item.title}`}
                      >
                        <PublicationStage item={item} fullShareUrl={fullShareUrl} t={t} />
                        {cardBody}
                      </a>
                    ) : (
                      <div
                        className="om-profile-card-main"
                        onClick={() => setDetailId(item.id)}
                      >
                        <PublicationStage item={item} fullShareUrl={fullShareUrl} t={t} />
                        {cardBody}
                      </div>
                    )}

                    <div className="om-profile-card-footer">
                      <div className="om-profile-footer-stats">
                        <span className="om-profile-stat-item" data-tone="violet">
                          <RemixIcon name="eye-fill" size={12} />
                          <span>{formatCompactMetric(item.stats.views + item.stats.plays)}</span>
                        </span>
                        <span className="om-profile-stat-item" data-tone="amber">
                          <RemixIcon name="thumb-up-fill" size={12} />
                          <span>{formatCompactMetric(item.stats.likes)}</span>
                        </span>
                      </div>

                      <div className="om-profile-card-footer-group">
                        {item.deploymentMode === 'local_preview' ? (
                          <Button type="button" size="md" variant="primary" disabled={isBusy} onClick={() => void handleUpgradeCloud(item)}>
                            {t('Deploy to Cloud')}
                          </Button>
                        ) : (
                          <Button type="button" size="md" variant="plain" className="om-profile-action-btn" onClick={() => void copyShareUrl(item.shareUrl, item.id)}>
                            <RemixIcon name={copiedId === item.id ? 'check-line' : 'file-copy-line'} size={13} />
                            <span>{t(copiedId === item.id ? 'Copied' : 'Copy')}</span>
                          </Button>
                        )}

                        <Menu
                          align="end"
                          aria-label={t('More actions')}
                          trigger={
                            <IconButton
                              type="button"
                              size="md"
                              variant="ghost"
                              aria-label={t('More actions')}
                              disabled={isBusy}
                              icon={<RemixIcon name="more-line" size={15} />}
                            />
                          }
                        >
                          {fullShareUrl && (
                            <MenuItem
                              icon={<RemixIcon name="external-link-line" size={14} />}
                              onClick={() => window.open(fullShareUrl, '_blank', 'noopener,noreferrer')}
                            >
                              {t('Open')}
                            </MenuItem>
                          )}
                          {item.deploymentMode === 'local_preview' && (
                            <MenuItem
                              icon={<RemixIcon name="file-copy-line" size={14} />}
                              onClick={() => void copyShareUrl(item.shareUrl, item.id)}
                            >
                              {t('Copy')}
                            </MenuItem>
                          )}
                          {qrUrl && (
                            <MenuItem
                              icon={<RemixIcon name="grid-line" size={14} />}
                              onClick={() => setQrItem({ title: item.title, url: fullShareUrl, qrUrl })}
                            >
                              {t('QR Code')}
                            </MenuItem>
                          )}
                          {item.id.startsWith('sub-') && (
                            <MenuItem
                              icon={<RemixIcon name="refresh-line" size={14} />}
                              onClick={() => {
                                setUpdatingItem(item);
                                setUploadOpen(true);
                              }}
                            >
                              {t('Update version')}
                            </MenuItem>
                          )}
                          {fullShareUrl && (
                            <MenuItem
                              icon={<RemixIcon name="code-s-slash-line" size={14} />}
                              onClick={() => {
                                void navigator.clipboard.writeText(buildHtmlEmbedCode(fullShareUrl, item.title)).catch(() => {});
                                onNotify?.(t('Embed code copied'), 'info');
                              }}
                            >
                              {t('Copy embed code')}
                            </MenuItem>
                          )}
                          {fullShareUrl && /^https?:\/\//i.test(fullShareUrl) && (
                            <MenuItem
                              icon={<RemixIcon name="share-forward-line" size={14} />}
                              onClick={() => window.open(buildShareOnXUrl(fullShareUrl, item.title), '_blank', 'noopener,noreferrer')}
                            >
                              {t('Share on X')}
                            </MenuItem>
                          )}
                          {item.id.startsWith('sub-') && (
                            <MenuItem
                              icon={<RemixIcon name="eye-line" size={14} />}
                              onClick={() => setDetailId(item.id)}
                            >
                              {t('Preview')}
                            </MenuItem>
                          )}
                          {canSubmit && (
                            <MenuItem
                              icon={<RemixIcon name="sparkling-line" size={14} />}
                              disabled={isBusy}
                              onClick={() => void handleSubmitCommunity(item)}
                            >
                              {t('Submit to Community')}
                            </MenuItem>
                          )}
                          {canWithdraw && item.id.startsWith('sub-') && (
                            <MenuItem
                              icon={<RemixIcon name="eye-off-line" size={14} />}
                              disabled={isBusy}
                              onClick={() => void handleWithdraw(item)}
                            >
                              {t('Withdraw')}
                            </MenuItem>
                          )}
                          {item.id.startsWith('sub-') && (
                            <>
                              <MenuSeparator />
                              <MenuItem
                                tone="danger"
                                icon={<RemixIcon name="delete-bin-line" size={14} />}
                                disabled={isBusy}
                                onClick={() => void handleDelete(item)}
                              >
                                {t('Delete')}
                              </MenuItem>
                            </>
                          )}
                        </Menu>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        ) : tab === 'saved' ? (
          savedAndLikedItems.length === 0 ? (
            <div className="om-profile-empty-card">
              <span className="om-profile-stage-emblem" data-category="motion-3d">
                <RemixIcon name="bookmark-fill" size={20} />
              </span>
              <span className="text-xs text-text-muted">
                {t('Bookmark or like items in HTML Community to keep them here.')}
              </span>
              <Button type="button" size="lg" variant="plain" className="om-profile-tonal-btn" onClick={onOpenHtmlCommunity}>
                <RemixIcon name="apps-2-fill" size={15} />
                <span>{t('Community', undefined, 'home nav')}</span>
              </Button>
            </div>
          ) : (
            <div className="om-profile-showcase-grid">
              {savedAndLikedItems.map(item => {
                const catMeta = CATEGORY_VISUAL_META[item.category];
                return (
                  <article key={item.id} className="om-profile-link-card">
                    <Button
                      type="button"
                      variant="plain"
                      className="om-profile-card-main om-profile-card-btn"
                      onClick={() => setDetailId(item.id)}
                    >
                      <div className="om-profile-card-stage" data-category={item.category}>
                        <HtmlItemThumb item={item} title={item.title} />
                        <div className="om-profile-card-stage-badges">
                          <span className="om-profile-cat-chip" data-category={item.category}>
                            <RemixIcon name={catMeta.fillIcon} size={11} />
                            <span>{t(catMeta.label)}</span>
                          </span>
                        </div>
                      </div>
                      <div className="om-profile-card-body">
                        <h3 className="om-profile-card-title" title={item.title}>{item.title}</h3>
                        {item.description && <p className="om-profile-card-desc">{item.description}</p>}
                      </div>
                    </Button>
                    <div className="om-profile-card-footer">
                      <div className="om-profile-footer-stats">
                        <span className="om-profile-stat-item">
                          <CreatorAvatar
                            authorId={item.authorId}
                            authorName={item.authorName}
                            avatarUrl={item.authorAvatar}
                            size="xs"
                          />
                          <span>{item.authorName}</span>
                        </span>
                        <span className="om-profile-stat-item" data-tone="violet">
                          <RemixIcon name="eye-fill" size={12} />
                          <span>{formatCompactMetric(item.stats.views + item.stats.plays)}</span>
                        </span>
                        <span className="om-profile-stat-item" data-tone="amber">
                          <RemixIcon name="thumb-up-fill" size={12} />
                          <span>{formatCompactMetric(item.stats.likes)}</span>
                        </span>
                      </div>

                      <div className="om-profile-card-footer-group">
                        {item.allowRemix && (
                          <Button type="button" size="md" variant="plain" className="om-profile-action-btn" onClick={() => onRemixItem(item)}>
                            <RemixIcon name="sparkling-fill" size={13} />
                            <span>{t('Remix')}</span>
                          </Button>
                        )}
                        <Menu
                          align="end"
                          aria-label={t('More actions')}
                          trigger={
                            <IconButton
                              type="button"
                              size="md"
                              variant="ghost"
                              aria-label={t('More actions')}
                              icon={<RemixIcon name="more-line" size={15} />}
                            />
                          }
                        >
                          <MenuItem
                            icon={<RemixIcon name="play-circle-line" size={14} />}
                            onClick={() => setDetailId(item.id)}
                          >
                            {t('Open')}
                          </MenuItem>
                          {item.shareUrl && (
                            <MenuItem
                              icon={<RemixIcon name="file-copy-line" size={14} />}
                              onClick={() => void copyShareUrl(item.shareUrl, item.id)}
                            >
                              {t('Copy share link')}
                            </MenuItem>
                          )}
                        </Menu>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        ) : (
          <div className="om-profile-following-panel">
            <div className="om-profile-following-grid">
              <div className="om-profile-following-card">
                <h3 className="om-profile-following-title">
                  <RemixIcon name="apps-2-fill" size={14} />
                  <span>{t('Followed Categories')}</span>
                </h3>
                <div className="om-html-topic-wrap">
                  {(data?.profile.follows.categories ?? []).length === 0 ? (
                    <span className="text-xs text-text-muted">{t('No followed categories yet.')}</span>
                  ) : (
                    data!.profile.follows.categories.map(cat => {
                      const catMeta = CATEGORY_VISUAL_META[cat];
                      const label = HTML_COMMUNITY_CATEGORY_META.find(c => c.id === cat)?.label ?? cat;
                      return (
                        <Button key={cat} type="button" size="sm" variant="plain" className="om-profile-action-btn" onClick={() => void handleUnfollow({ category: cat })}>
                          <RemixIcon name={catMeta.fillIcon} size={12} />
                          <span>{t(label)}</span>
                          <RemixIcon name="close-line" size={12} />
                        </Button>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="om-profile-following-card">
                <h3 className="om-profile-following-title">
                  <RemixIcon name="flashlight-fill" size={14} />
                  <span>{t('Followed Topics')}</span>
                </h3>
                <div className="om-html-topic-wrap">
                  {(data?.profile.follows.topics ?? []).length === 0 ? (
                    <span className="text-xs text-text-muted">{t('No followed topics yet.')}</span>
                  ) : (
                    data!.profile.follows.topics.map(tp => (
                      <Button key={tp} type="button" size="sm" variant="plain" className="om-profile-action-btn" onClick={() => void handleUnfollow({ topic: tp })}>
                        <span>#{tp}</span>
                        <RemixIcon name="close-line" size={12} />
                      </Button>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="om-profile-reset-bar">
              <span className="text-xs text-text-muted">{t('Personalized ranking adapts automatically from your views, likes, and remixes.')}</span>
              <Button type="button" size="sm" variant="plain" className="om-profile-action-btn" onClick={() => void handleUnfollow({ resetRecommendations: true })}>
                {t('Reset recommendations')}
              </Button>
            </div>
          </div>
        )}

        <HtmlCommunityUploadDialog
          open={uploadOpen}
          updatingItem={updatingItem}
          onClose={() => {
            setUploadOpen(false);
            setUpdatingItem(null);
          }}
          onUploaded={() => { void loadProfile(); }}
          onOpenProfile={() => selectTab('links')}
          onNotify={onNotify}
        />

        <HtmlCommunityDetailModal
          itemId={detailId}
          onClose={() => setDetailId(null)}
          onRemix={onRemixItem}
          onItemUpdated={() => { void loadProfile(); }}
          onSelectTopic={() => {
            setDetailId(null);
            onOpenHtmlCommunity();
          }}
        />

        {qrItem && (
          <Dialog.Root open onOpenChange={next => { if (!next) setQrItem(null); }}>
            <Dialog.Portal>
              <Dialog.Backdrop className="om-design-dialog-backdrop" />
              <Dialog.Popup className="om-profile-qr-dialog" aria-label={t('QR Code')}>
                <div className="flex items-center justify-between gap-2">
                  <Dialog.Title className="m-0 min-w-0 flex-1 truncate text-sm font-bold text-text-0">
                    {qrItem.title}
                  </Dialog.Title>
                  <IconButton
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t('Close')}
                    onClick={() => setQrItem(null)}
                    icon={<RemixIcon name="close-line" size={16} />}
                  />
                </div>
                <div className="om-profile-qr-frame">
                  <img src={qrItem.qrUrl} alt={t('Share QR code')} width={160} height={160} />
                </div>
                <div className="grid gap-1 text-center">
                  <span className="text-xs font-medium text-text-0">{t('Scan to open on mobile')}</span>
                  <span className="truncate font-mono text-xs text-text-muted" title={qrItem.url}>{qrItem.url}</span>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button type="button" size="md" variant="plain" className="om-profile-action-btn" onClick={() => void copyShareUrl(qrItem.url, 'qr-dialog')}>
                    <RemixIcon name={copiedId === 'qr-dialog' ? 'check-line' : 'file-copy-line'} size={13} />
                    <span>{t(copiedId === 'qr-dialog' ? 'Copied' : 'Copy')}</span>
                  </Button>
                  <Button type="button" size="md" variant="primary" onClick={() => setQrItem(null)}>
                    {t('Done')}
                  </Button>
                </div>
              </Dialog.Popup>
            </Dialog.Portal>
          </Dialog.Root>
        )}
      </div>
    </div>
  );
}
