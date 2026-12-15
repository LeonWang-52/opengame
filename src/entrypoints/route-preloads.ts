export type RoutePreloadKey = 'explore' | 'design' | 'game';

export type RoutePreloadEntry = {
  images?: string[];
  modules?: string[];
  styles?: string[];
};

export type RoutePreloadManifest = Partial<Record<RoutePreloadKey, RoutePreloadEntry>>;

const SAFE_PRELOAD_ASSET_PATH = /^\/editor-assets\/[A-Za-z0-9._-]+$/;

/**
 * Maps an incoming SPA pathname to its route-preload manifest bucket.
 * Covers both canonical routes (`/explore`, `/design`, `/design/<scene>`) and
 * `/studios/*` aliases while excluding `/design/projects/*` editor documents.
 */
export function routePreloadKeyForPath(pathname: string): RoutePreloadKey | null {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (normalized === '/' || normalized === '/explore') return 'explore';
  if (
    normalized === '/design'
    || (normalized.startsWith('/design/') && normalized !== '/design/projects' && !normalized.startsWith('/design/projects/'))
    || normalized === '/studios/design'
    || normalized.startsWith('/studios/design/')
  ) {
    return 'design';
  }
  if (normalized === '/studios/game' || normalized.startsWith('/studios/game/')) return 'game';
  return null;
}

export function renderRoutePreloadHints(
  manifest: RoutePreloadManifest | null,
  routeKey: RoutePreloadKey | null,
  existingHtml: string,
): string {
  if (!manifest || !routeKey) return '';
  const entry = manifest[routeKey];
  if (!entry) return '';
  const safeAssetPath = (value: unknown): value is string =>
    typeof value === 'string' && SAFE_PRELOAD_ASSET_PATH.test(value);
  const tags: string[] = [];
  for (const href of entry.images ?? []) {
    if (safeAssetPath(href) && !existingHtml.includes(`href="${href}"`)) {
      tags.push(`<link rel="preload" as="image" href="${href}" fetchpriority="high">`);
    }
  }
  for (const href of entry.modules ?? []) {
    if (safeAssetPath(href) && !existingHtml.includes(`href="${href}"`) && !existingHtml.includes(`src="${href}"`)) {
      tags.push(`<link rel="modulepreload" crossorigin href="${href}">`);
    }
  }
  for (const href of entry.styles ?? []) {
    if (safeAssetPath(href) && !existingHtml.includes(`href="${href}"`)) {
      tags.push(`<link rel="preload" as="style" href="${href}">`);
    }
  }
  return tags.join('');
}
