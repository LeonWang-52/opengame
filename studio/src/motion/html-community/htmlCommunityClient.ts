import type {
  HtmlBundleOptimizationSummary,
  HtmlCommunityCategory,
  HtmlCommunityComment,
  HtmlCommunityFeedResponse,
  HtmlCommunityItem,
  HtmlCommunityModerationStatus,
  HtmlCommunityReactionId,
  HtmlCommunitySortMode,
  HtmlProfileCoverPreset,
  HtmlUserEngagementAction,
  HtmlUserFollows,
  HtmlUserProfile,
  HtmlUserProfileResponse,
} from '../../../../shared/html-community';
import type { WebPublicationRecord, WebPublishTargetKind } from '../../../../shared/web-publish';

const BASE = '/motion-api/html-community';
const VISITOR_SEED_KEY = 'om.htmlCommunity.visitorSeed.v1';

export function getHtmlVisitorSeed(): string {
  if (typeof window === 'undefined') return 'server';
  try {
    const existing = window.localStorage.getItem(VISITOR_SEED_KEY)?.trim();
    if (existing) return existing;
    const generated = `v-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    window.localStorage.setItem(VISITOR_SEED_KEY, generated);
    return generated;
  } catch {
    return 'session-default';
  }
}

export class HtmlCommunityApiError extends Error {
  status: number;
  code: string;
  settingsHandoff?: unknown;
  constructor(message: string, status: number, code: string, settingsHandoff?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.settingsHandoff = settingsHandoff;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const errObj = payload?.error;
    throw new HtmlCommunityApiError(
      errObj?.message || payload?.message || `Request failed (${res.status})`,
      res.status,
      errObj?.code || 'REQUEST_FAILED',
      errObj?.settingsHandoff,
    );
  }
  return payload as T;
}

export const htmlCommunityClient = {
  fetchFeed(params: {
    sort?: HtmlCommunitySortMode;
    category?: HtmlCommunityCategory | 'all';
    topic?: string;
    query?: string;
    limit?: number;
    cursor?: string | null;
    exclude?: readonly string[];
    seed?: string;
  } = {}): Promise<HtmlCommunityFeedResponse> {
    const query = new URLSearchParams();
    if (params.sort) query.set('sort', params.sort);
    if (params.category && params.category !== 'all') query.set('category', params.category);
    if (params.topic) query.set('topic', params.topic);
    if (params.query) query.set('q', params.query);
    if (params.limit) query.set('limit', String(params.limit));
    if (params.cursor) query.set('cursor', params.cursor);
    if (params.exclude?.length) query.set('exclude', params.exclude.join(','));
    query.set('seed', params.seed || getHtmlVisitorSeed());
    return requestJson<HtmlCommunityFeedResponse>(`${BASE}/feed?${query.toString()}`);
  },

  fetchItem(id: string): Promise<{
    item: HtmlCommunityItem;
    comments: HtmlCommunityComment[];
    related: HtmlCommunityItem[];
    viewer: { liked: boolean; bookmarked: boolean; reactions: HtmlCommunityReactionId[] };
  }> {
    return requestJson(`${BASE}/items/${encodeURIComponent(id)}`);
  },

  uploadAndDeploy(body: {
    mode?: 'html' | 'files' | 'zip' | 'path' | 'project';
    htmlContent?: string;
    files?: Array<{ path: string; contentBase64: string }>;
    zipBase64?: string;
    project?: { targetKind: 'design' | 'game' | 'motion'; targetId: string };
    title?: string;
    description?: string;
    category?: HtmlCommunityCategory;
    tags?: string[];
    allowRemix?: boolean;
    submitToCommunity?: boolean;
    allowLocalFallback?: boolean;
    entryPath?: string;
    updateSubmissionId?: string;
  }): Promise<{
    item: HtmlCommunityItem;
    deployment: WebPublicationRecord | null;
    notice: string;
    optimization?: HtmlBundleOptimizationSummary;
  }> {
    return requestJson(`${BASE}/upload-deploy`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  submitExisting(body: {
    submissionId?: string;
    targetKind?: WebPublishTargetKind;
    targetId?: string;
    title?: string;
    description?: string;
    category?: HtmlCommunityCategory;
    tags?: string[];
    allowRemix?: boolean;
  }): Promise<{ submission: HtmlCommunityItem }> {
    return requestJson(`${BASE}/submissions`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  withdrawSubmission(id: string): Promise<{ submission: HtmlCommunityItem }> {
    return requestJson(`${BASE}/submissions/${encodeURIComponent(id)}/withdraw`, { method: 'POST' });
  },

  upgradeToCloud(id: string): Promise<{ submission: HtmlCommunityItem }> {
    return requestJson(`${BASE}/submissions/${encodeURIComponent(id)}/upgrade-cloud`, { method: 'POST' });
  },

  deleteSubmission(id: string, unpublish = false): Promise<{ deleted: boolean }> {
    return requestJson(`${BASE}/submissions/${encodeURIComponent(id)}${unpublish ? '?unpublish=1' : ''}`, {
      method: 'DELETE',
    });
  },

  interact(
    id: string,
    body: {
      action: HtmlUserEngagementAction;
      on?: boolean;
      reaction?: HtmlCommunityReactionId;
      dwellMs?: number;
    },
  ): Promise<{ item: HtmlCommunityItem; viewer: HtmlUserProfile }> {
    return requestJson(`${BASE}/items/${encodeURIComponent(id)}/interact`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  addComment(id: string, body: { body: string; parentId?: string | null }): Promise<{
    comment: HtmlCommunityComment;
    comments: HtmlCommunityComment[];
  }> {
    return requestJson(`${BASE}/items/${encodeURIComponent(id)}/comments`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updateFollows(body: {
    category?: HtmlCommunityCategory;
    topic?: string;
    authorId?: string;
    on?: boolean;
    resetRecommendations?: boolean;
  }): Promise<{ follows: HtmlUserFollows }> {
    return requestJson(`${BASE}/follows`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },

  fetchProfile(): Promise<HtmlUserProfileResponse> {
    return requestJson(`${BASE}/profile`);
  },

  updateProfile(body: {
    displayName?: string;
    handle?: string;
    bio?: string;
    website?: string | null;
    avatarUrl?: string | null;
    coverUrl?: string | null;
    coverPreset?: HtmlProfileCoverPreset;
  }): Promise<{ profile: HtmlUserProfile }> {
    return requestJson(`${BASE}/profile`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },

  uploadProfileMedia(body: {
    kind: 'avatar' | 'cover';
    dataBase64: string;
    mime: string;
  }): Promise<{ url: string; profile: HtmlUserProfile }> {
    return requestJson(`${BASE}/profile/media`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  fetchModerationQueue(status: HtmlCommunityModerationStatus | 'all' = 'all'): Promise<{
    items: HtmlCommunityItem[];
    pendingCount: number;
  }> {
    return requestJson(`${BASE}/moderation/queue?status=${encodeURIComponent(status)}`);
  },

  reviewModeration(
    id: string,
    body: { decision: 'approve' | 'feature' | 'reject'; reason?: string },
  ): Promise<{ submission: HtmlCommunityItem }> {
    return requestJson(`${BASE}/moderation/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  fetchWorkspaceProjects(): Promise<{
    projects: Array<{ targetKind: 'design' | 'game' | 'motion'; targetId: string; title: string; updatedAt: number }>;
  }> {
    return requestJson(`${BASE}/workspace-projects`);
  },
};

export function localizeHtmlItem(
  item: HtmlCommunityItem,
  locale: string,
): { title: string; description: string } {
  if (locale.toLowerCase().startsWith('zh') && item.i18n?.['zh-CN']) {
    return {
      title: item.i18n['zh-CN'].title || item.title,
      description: item.i18n['zh-CN'].description || item.description,
    };
  }
  return { title: item.title, description: item.description };
}
