// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesTracePropagationTargets } from '@sentry/core';
import {
  RUNTIME_CONFIG_GLOBAL_KEY,
  type BrowserObservabilityConfig,
} from '@openmotion/observability/config';
import {
  addObservabilityBreadcrumb,
  captureBrowserException,
  captureReactBoundaryError,
  captureStudioRenderCrash,
  createReactRootErrorHandlers,
  flushBrowserObservability,
  initBrowserObservability,
  isBrowserObservabilityEnabled,
  recordPerformanceMetric,
  rememberStudioCrashFrame,
  resetBrowserObservabilityForTests,
  setObservabilityContext,
  waitForBrowserObservabilityReady,
  type SentryBrowserSdkLike,
} from '@openmotion/observability/browser';

const TEST_DSN = 'https://publickey@sentry.example.invalid/42';

function createFakeSdk() {
  let capturedOptions: Record<string, unknown> | null = null;
  const sdk: SentryBrowserSdkLike = {
    init: vi.fn((options) => {
      capturedOptions = options as Record<string, unknown>;
      return undefined;
    }) as unknown as SentryBrowserSdkLike['init'],
    browserTracingIntegration: vi.fn((opts) => ({
      name: 'BrowserTracing',
      opts,
    })) as unknown as SentryBrowserSdkLike['browserTracingIntegration'],
    captureException: vi.fn(() => 'evt-1'),
    captureReactException: vi.fn(() => 'react-evt-1'),
    reactErrorHandler: vi.fn(() => vi.fn()),
    setUser: vi.fn(),
    setTag: vi.fn(),
    setContext: vi.fn(),
    addBreadcrumb: vi.fn(),
    flush: vi.fn(async () => true),
    metrics: {
      count: vi.fn(),
      gauge: vi.fn(),
      distribution: vi.fn(),
    },
  };
  return {
    sdk,
    getOptions: () => capturedOptions,
  };
}

describe('@openmotion/observability/browser', () => {
  beforeEach(() => {
    resetBrowserObservabilityForTests();
    delete (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY];
  });

  afterEach(() => {
    resetBrowserObservabilityForTests();
    delete (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY];
  });

  it.each([false, true])('omits trace headers on storage redirect routes (custom targets: %s)', custom => {
    const { sdk, getOptions } = createFakeSdk();
    const origin = window.location.origin;
    initBrowserObservability({ sdk, config: {
      dsn: TEST_DSN, environment: 'test', tracesSampleRate: 1,
      ...(custom && { tracePropagationTargets: [origin, '/motion-api/', 'https://services.example.test/'] }),
    } });
    const targets = getOptions()!.tracePropagationTargets as Array<string | RegExp>;
    function propagates(input: string) {
      const url = new URL(input, origin);
      return matchesTracePropagationTargets(url.href, targets) ||
        (url.origin === origin && matchesTracePropagationTargets(url.pathname, targets));
    }
    for (const path of [
      '/api/projects/p/preview/assets/soundtrack.m4a?original=1',
      '/api/projects/p/sprite-sheet/0/video.mp4', '/api/projects/p/thumbnail?time=1',
      '/api/projects/p/image-thumbnail/assets/image.webp', '/api/projects/p/renders/file/export.mp4',
      '/motion-api/assets/a/versions/v/file', '/motion-api/assets/a/versions/v/file?frame=1', '/motion-api/assets/a/versions/v/thumbnail',
      '/motion-api/project-archives/a/file', '/motion-api/exports/j/view', '/api/render/j/view?frame=1', '/api/render/j/download',
      '/api/templates/t/poster', '/motion-api/templates/t/source/assets/font.woff2', '/api/template-source/t/logo.svg',
      'https://storage.example.test/catalog/blobs/b',
    ]) expect(propagates(path), path).toBe(false);
    for (const path of [
      '/motion-api/projects', '/api/projects/p/waveform/assets/soundtrack.m4a',
      '/api/projects/p/file-source?path=assets/soundtrack.m4a', '/motion-api/preview/open',
      '/api/render/j/progress', '/motion-api/templates/t/clone',
    ]) expect(propagates(path), path).toBe(true);
    expect(propagates('https://services.example.test/health')).toBe(custom);
  });

  it('stays completely disabled (no-op) and never triggers lazy loader when runtime config is absent', async () => {
    const loader = vi.fn(async () => createFakeSdk().sdk);
    expect(initBrowserObservability({ loader })).toBe(false);
    expect(isBrowserObservabilityEnabled()).toBe(false);
    expect(loader).not.toHaveBeenCalled();

    expect(captureBrowserException(new Error('ignored'))).toBeUndefined();
    expect(captureReactBoundaryError(new Error('ignored'), { componentStack: '' })).toBeUndefined();
    expect(captureStudioRenderCrash(new Error('ignored'), 'RouteErrorBoundary')).toBe('unknown');
    expect(createReactRootErrorHandlers()).toEqual({});
    setObservabilityContext({ userId: 'u-1', workspaceId: 'w-1', projectId: 'p-1' });
    recordPerformanceMetric('openmotion.studio.load_ms', 120, { unit: 'millisecond' });
    addObservabilityBreadcrumb({ category: 'studio', message: 'opened' });
    expect(await flushBrowserObservability()).toBe(false);
    expect(loader).not.toHaveBeenCalled();
  });

  it('lazily loads the Sentry SDK when configured and replays buffered early-boot calls', async () => {
    const config: BrowserObservabilityConfig = {
      dsn: TEST_DSN,
      environment: 'production',
      release: 'openmotion@1.0.0',
      tracesSampleRate: 0.1,
    };
    (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY] = config;

    const { sdk } = createFakeSdk();
    let resolveLoader!: (value: SentryBrowserSdkLike) => void;
    const loader = vi.fn(
      () =>
        new Promise<SentryBrowserSdkLike>((resolve) => {
          resolveLoader = resolve;
        }),
    );

    expect(initBrowserObservability({ loader })).toBe(true);
    expect(isBrowserObservabilityEnabled()).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(sdk.init).not.toHaveBeenCalled();

    // Early calls before the async chunk arrives are buffered cleanly
    setObservabilityContext({ userId: 'u-early', workspaceId: 'ws-early', projectId: 'p-early' });
    addObservabilityBreadcrumb({ category: 'boot', message: 'starting' });
    recordPerformanceMetric('openmotion.studio.load_ms', 88, { unit: 'millisecond' });
    const rootHandlers = createReactRootErrorHandlers();
    rootHandlers.onUncaughtError?.(new Error('early root boom'), { componentStack: '\n in Root' });

    resolveLoader(sdk);
    expect(await waitForBrowserObservabilityReady()).toBe(true);

    expect(sdk.init).toHaveBeenCalledTimes(1);
    expect(sdk.setUser).toHaveBeenCalledWith({ id: 'u-early' });
    expect(sdk.setTag).toHaveBeenCalledWith('workspace_id', 'ws-early');
    expect(sdk.setTag).toHaveBeenCalledWith('project_id', 'p-early');
    expect(sdk.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'boot', message: 'starting' }),
    );
    expect(sdk.metrics.distribution).toHaveBeenCalledWith('openmotion.studio.load_ms', 88, {
      unit: 'millisecond',
    });
    expect(sdk.setTag).toHaveBeenCalledWith('error_boundary', 'ReactRootUncaught');
    expect(sdk.captureReactException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'early root boom' }),
      { componentStack: '\n in Root' },
    );
  });

  it('never treats formatted text as a frame, even for a loaded module and a matching error header', () => {
    const url = 'https://studio.example.invalid/editor-assets/page-AbC123xy.js';
    vi.stubGlobal('location', new URL(url));
    vi.stubGlobal('performance', { getEntriesByName: () => [{ initiatorType: 'script', responseStatus: 200 }] });
    try {
      const error = new Error('message at ' + url + ':101:102\n    at ' + url + ':103:104');
      error.name = 'custom\n    at ' + url + ':105:106';
      error.stack = error.toString() + '\n    at Page (' + url + ':7:18)';
      rememberStudioCrashFrame(error);
      expect(captureStudioRenderCrash(error, 'RouteErrorBoundary')).toBe('unknown');
      error.message = error.message.split('\n')[0];
      rememberStudioCrashFrame(error);
      expect(captureStudioRenderCrash(error, 'SettingsSurfaceBoundary')).toBe('unknown');
      error.message = 'different from the cached stack';
      rememberStudioCrashFrame(error);
      expect(captureStudioRenderCrash(error, 'RouteErrorBoundary')).toBe('unknown');
      error.stack = error.toString() + '\n    at arbitrary note at ' + url + ':99:99';
      rememberStudioCrashFrame(error);
      expect(captureStudioRenderCrash(error, 'SettingsSurfaceBoundary')).toBe('unknown');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves native stack formatting and leaves existing formatters alone', () => {
    const previous = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
    try {
      Reflect.deleteProperty(Error, 'prepareStackTrace');
      const fresh = new Error('original message');
      rememberStudioCrashFrame(fresh);
      expect(fresh.stack).toMatch(/^Error: original message\n    at /);
      const cached = new Error('cached message');
      const original = cached.stack;
      rememberStudioCrashFrame(cached);
      expect(cached.stack).toBe(original);
      expect(Object.hasOwn(Error, 'prepareStackTrace')).toBe(false);

      const format = vi.fn(() => 'custom format');
      Error.prepareStackTrace = format;
      const custom = new Error('private');
      rememberStudioCrashFrame(custom);
      expect(Error.prepareStackTrace).toBe(format);
      expect(format).not.toHaveBeenCalled();
      expect(custom.stack).toBe('custom format');
      expect(captureStudioRenderCrash(custom, 'RouteErrorBoundary')).toBe('unknown');
    } finally {
      if (previous) Object.defineProperty(Error, 'prepareStackTrace', previous);
      else Reflect.deleteProperty(Error, 'prepareStackTrace');
    }
  });

  it('buffers only the prepared render event and honors Lens decisions without inheriting scope data', async () => {
    const { sdk } = createFakeSdk();
    const sendEvent = vi.fn();
    const beforeSend = vi.fn().mockReturnValue({ user: { id: 'private' } });
    vi.mocked(sdk.init).mockReturnValue({ sendEvent, getOptions: () => ({ beforeSend }) } as ReturnType<typeof sdk.init>);
    initBrowserObservability({
      config: { dsn: TEST_DSN, environment: 'test', tracesSampleRate: 0 },
      loader: async () => sdk,
    });
    const error = new Error('private');
    Object.defineProperty(error, 'stack', { get() { throw new Error('private'); } });
    rememberStudioCrashFrame(error);
    captureStudioRenderCrash(error, 'RouteErrorBoundary');
    expect(sendEvent).not.toHaveBeenCalled();
    expect(await waitForBrowserObservabilityReady()).toBe(true);
    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(sendEvent.mock.calls[0][0].fingerprint).toEqual(['StudioRenderError', 'RouteErrorBoundary', 'unknown']);
    expect(JSON.stringify([sendEvent.mock.calls, beforeSend.mock.calls])).not.toContain('private');

    beforeSend.mockReturnValueOnce(null);
    captureStudioRenderCrash(error, 'SettingsSurfaceBoundary');
    await Promise.resolve();
    expect(sendEvent).toHaveBeenCalledTimes(1);
    sendEvent.mockImplementationOnce(() => { throw new Error('transport failure'); });
    captureStudioRenderCrash(error, 'SettingsSurfaceBoundary');
    await Promise.resolve();
    expect(sendEvent).toHaveBeenCalledTimes(2);
    expect(sdk.setTag).not.toHaveBeenCalledWith('error_boundary', expect.anything());
    expect(sdk.captureException).not.toHaveBeenCalled();
    expect(sdk.captureReactException).not.toHaveBeenCalled();
  });

  it('fails closed cleanly if the lazy Sentry SDK chunk fails to load', async () => {
    (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY] = {
      dsn: TEST_DSN,
      environment: 'production',
      tracesSampleRate: 0.1,
    };
    const loader = vi.fn(async () => {
      throw new Error('chunk fetch failed');
    });

    expect(initBrowserObservability({ loader })).toBe(true);
    expect(await waitForBrowserObservabilityReady()).toBe(false);
    expect(isBrowserObservabilityEnabled()).toBe(false);
  });

  it('initializes from window runtime config with privacy, tracing, sanitization, and session cap', async () => {
    const config: BrowserObservabilityConfig = {
      dsn: TEST_DSN,
      environment: 'production',
      release: 'openmotion@1.0.0',
      tracesSampleRate: 0.25,
      previewOrigin: 'https://preview.openmotion.example.com',
      appVersion: '1.0.0',
      deploymentMode: 'cloud-container',
    };
    (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY] = config;

    const { sdk, getOptions } = createFakeSdk();
    expect(initBrowserObservability({ sdk })).toBe(true);
    // Idempotent second call
    expect(initBrowserObservability({ sdk })).toBe(true);
    expect(sdk.init).toHaveBeenCalledTimes(1);
    expect(isBrowserObservabilityEnabled()).toBe(true);

    const options = getOptions()!;
    expect(options.dsn).toBe(TEST_DSN);
    expect(options.environment).toBe('production');
    expect(options.release).toBe('openmotion@1.0.0');
    expect(options.sendDefaultPii).toBe(false);
    expect(options.propagateTraceparent).toBe(true);
    expect(options.tracesSampleRate).toBe(0.25);
    expect(sdk.browserTracingIntegration).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldCreateSpanForRequest: expect.any(Function),
      }),
    );

    // Trace propagation only matches same-origin API routes (never S3 presigned URLs)
    const targets = options.tracePropagationTargets as Array<string | RegExp>;
    expect(targets.some((t) => t instanceof RegExp && t.test('/motion-api/projects'))).toBe(true);
    expect(
      targets.some((t) => t instanceof RegExp && t.test('https://s3.example.com/bucket/object')),
    ).toBe(false);

    // beforeSend filters noise & preview origin, sanitizes URLs, and caps session error volume at 50
    const beforeSend = options.beforeSend as (
      event: Record<string, unknown>,
      hint?: Record<string, unknown>,
    ) => Record<string, unknown> | null;
    expect(beforeSend({ message: 'ResizeObserver loop limit exceeded' })).toBeNull();
    expect(
      beforeSend({
        exception: {
          values: [
            {
              type: 'Error',
              value: 'preview error',
              stacktrace: {
                frames: [{ abs_path: 'https://preview.openmotion.example.com/api/projects/p1/preview' }],
              },
            },
          ],
        },
      }),
    ).toBeNull();

    const sanitized = beforeSend({
      message: 'Failed fetch https://motion.example.com/api/projects/p1/preview?preview_token=secret999',
      request: { cookies: { om_session: 'secret' }, data: { body: 'private' } },
    });
    expect(sanitized).not.toBeNull();
    expect(String(sanitized?.message)).not.toContain('secret999');
    expect((sanitized?.request as Record<string, unknown>)?.cookies).toBeUndefined();

    // 49 more allowed events hit the 50-event session cap; 51st is dropped
    for (let i = 0; i < 49; i++) {
      expect(beforeSend({ message: `err-${i}` })).not.toBeNull();
    }
    expect(beforeSend({ message: 'err-over-cap' })).toBeNull();

    // beforeBreadcrumb drops Sentry ingest URLs
    const beforeBreadcrumb = options.beforeBreadcrumb as (
      crumb: Record<string, unknown>,
    ) => Record<string, unknown> | null;
    expect(
      beforeBreadcrumb({ category: 'fetch', data: { url: 'https://sentry.example.invalid/api/42/envelope/' } }),
    ).toBeNull();

    // React root handlers omit onCaughtError to avoid duplicating ErrorBoundary reports
    const rootHandlers = createReactRootErrorHandlers();
    expect(typeof rootHandlers.onUncaughtError).toBe('function');
    expect(typeof rootHandlers.onRecoverableError).toBe('function');
    expect('onCaughtError' in rootHandlers).toBe(false);

    // Boundary capture and non-PII context tagging
    expect(
      captureReactBoundaryError(new Error('crash'), { componentStack: '\n in Timeline' }, 'StudioErrorBoundary'),
    ).toBe('react-evt-1');
    expect(sdk.setTag).toHaveBeenCalledWith('error_boundary', 'StudioErrorBoundary');
    expect(sdk.captureReactException).toHaveBeenCalledWith(expect.any(Error), {
      componentStack: '\n in Timeline',
    });

    setObservabilityContext({
      userId: 'user-123',
      workspaceId: 'ws-456',
      workspaceRole: 'editor',
      projectId: 'proj-789',
      sessionId: 'sess-1',
      page: 'editor',
      authMode: 'oidc',
      hostKind: 'desktop',
      shellVersion: '0.2.1',
      hostPlatform: 'darwin',
      releaseChannel: 'stable',
    });
    expect(sdk.setUser).toHaveBeenCalledWith({ id: 'user-123' });
    expect(sdk.setTag).toHaveBeenCalledWith('workspace_id', 'ws-456');
    expect(sdk.setTag).toHaveBeenCalledWith('project_id', 'proj-789');
    expect(sdk.setTag).toHaveBeenCalledWith('studio_page', 'editor');
    expect(sdk.setTag).toHaveBeenCalledWith('host_kind', 'desktop');
    expect(sdk.setTag).toHaveBeenCalledWith('shell_version', '0.2.1');
    expect(sdk.setTag).toHaveBeenCalledWith('host_platform', 'darwin');
    expect(sdk.setTag).toHaveBeenCalledWith('release_channel', 'stable');

    // Performance metrics
    recordPerformanceMetric('openmotion.preview.first_frame_ms', 412, {
      unit: 'millisecond',
      attributes: { clip_count: 5 },
    });
    recordPerformanceMetric('openmotion.preview.first_frame_ms', -10, { unit: 'millisecond' });
    expect(sdk.metrics.distribution).toHaveBeenCalledTimes(1);
    expect(sdk.metrics.distribution).toHaveBeenCalledWith('openmotion.preview.first_frame_ms', 412, {
      unit: 'millisecond',
      attributes: { clip_count: 5 },
    });

    expect(await flushBrowserObservability(500)).toBe(true);
    expect(sdk.flush).toHaveBeenCalledWith(500);
  });

  it('captures first-party HTTP 4xx/5xx and CDN/same-origin resource errors while skipping storage redirects and previewOrigin', async () => {
    const happyDomCtrl = (globalThis as unknown as { happyDOM?: { setURL: (url: string) => void } }).happyDOM;
    const prevHref = window.location.href;
    happyDomCtrl?.setURL('https://app.open-design.ai/studio');

    const captured: Array<{
      error: unknown;
      level?: string;
      tags: Record<string, string>;
      extras: Record<string, unknown>;
      fingerprint?: string[];
    }> = [];

    const { sdk } = createFakeSdk();
    let activeScope: {
      level?: string;
      tags: Record<string, string>;
      extras: Record<string, unknown>;
      fingerprint?: string[];
    } | null = null;
    sdk.withScope = vi.fn((cb: (scope: unknown) => void) => {
      activeScope = { tags: {}, extras: {} };
      const scope = {
        setLevel: (lvl: string) => {
          if (activeScope) activeScope.level = lvl;
        },
        setTag: (k: string, v: string) => {
          if (activeScope) activeScope.tags[k] = v;
        },
        setExtras: (e: Record<string, unknown>) => {
          if (activeScope) Object.assign(activeScope.extras, e);
        },
        setFingerprint: (fp: string[]) => {
          if (activeScope) activeScope.fingerprint = fp;
        },
      };
      try {
        cb(scope);
      } finally {
        activeScope = null;
      }
    }) as unknown as SentryBrowserSdkLike['withScope'];
    sdk.captureException = vi.fn((err: unknown) => {
      captured.push({
        error: err,
        level: activeScope?.level,
        tags: { ...(activeScope?.tags ?? {}) },
        extras: { ...(activeScope?.extras ?? {}) },
        fingerprint: activeScope?.fingerprint,
      });
      return `evt-${captured.length}`;
    }) as unknown as SentryBrowserSdkLike['captureException'];

    const origFetch = window.fetch;
    window.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/motion-api/projects/broken')) {
        return new Response('Bad Gateway', {
          status: 502,
          statusText: 'Bad Gateway',
          headers: { 'x-request-id': 'req-502-abc' },
        });
      }
      if (url.includes('/motion-api/projects/missing')) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      }
      if (url.includes('/motion-api/assets/a1/versions/v1/file')) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.includes('preview.openmotion.example.com')) {
        return new Response('Preview Error', { status: 500 });
      }
      if (url.includes('/t/events')) {
        return new Response('Collector Unavailable', { status: 503 });
      }
      return new Response('OK', { status: 200 });
    }) as typeof fetch;

    const elements: HTMLElement[] = [];
    const dispatchResourceError = (el: HTMLElement) => {
      document.body.appendChild(el);
      elements.push(el);
      el.dispatchEvent(new Event('error', { bubbles: false }));
    };

    try {
      expect(
        initBrowserObservability({
          sdk,
          config: {
            dsn: TEST_DSN,
            environment: 'test',
            tracesSampleRate: 0.1,
            previewOrigin: 'https://preview.openmotion.example.com',
          },
        }),
      ).toBe(true);

      // 1. HTTP error capture (5xx -> error, 4xx -> warning; skips storage redirects, previewOrigin, /t/events)
      await window.fetch('/motion-api/projects/broken');
      await window.fetch('/motion-api/projects/missing');
      await window.fetch('/motion-api/assets/a1/versions/v1/file');
      await window.fetch('https://preview.openmotion.example.com/api/render');
      await window.fetch('/t/events');

      // 2. Resource error capture (first-party CDN + same-origin script captured; skips preview, storage redirect, 3rd-party)
      const cdnImg = document.createElement('img');
      cdnImg.setAttribute('src', 'https://r.open-design.ai/opengame/covers/demo.webp?token=secret123');
      dispatchResourceError(cdnImg);

      const appScript = document.createElement('script');
      appScript.type = 'application/json';
      appScript.setAttribute('src', '/assets/index-abc123.js');
      dispatchResourceError(appScript);

      const previewImg = document.createElement('img');
      previewImg.setAttribute('src', 'https://preview.openmotion.example.com/sprites/hero.png');
      dispatchResourceError(previewImg);

      const storageThumb = document.createElement('img');
      storageThumb.setAttribute('src', '/motion-api/assets/a1/versions/v1/thumbnail');
      dispatchResourceError(storageThumb);

      const thirdPartyImg = document.createElement('img');
      thirdPartyImg.setAttribute('src', 'https://third-party.example.net/pixel.gif');
      dispatchResourceError(thirdPartyImg);

      const httpCaptures = captured.filter((c) => c.tags.error_source === 'http_client');
      expect(httpCaptures).toHaveLength(2);
      expect(httpCaptures[0]).toMatchObject({
        level: 'error',
        tags: {
          error_source: 'http_client',
          http_method: 'GET',
          http_status: '502',
          http_status_class: '5xx',
          request_id: 'req-502-abc',
        },
        fingerprint: ['http-client-error', 'GET', '502', '/motion-api/projects/broken'],
      });
      expect(httpCaptures[1]).toMatchObject({
        level: 'warning',
        tags: {
          error_source: 'http_client',
          http_method: 'GET',
          http_status: '404',
          http_status_class: '4xx',
        },
      });

      const resourceCaptures = captured.filter((c) => c.tags.error_source === 'resource_load');
      expect(resourceCaptures).toHaveLength(2);
      expect(resourceCaptures[0]).toMatchObject({
        level: 'warning',
        tags: {
          error_source: 'resource_load',
          resource_tag: 'img',
        },
      });
      expect(String(resourceCaptures[0]?.extras.url)).toContain('https://r.open-design.ai/opengame/covers/demo.webp');
      expect(String(resourceCaptures[0]?.extras.url)).not.toContain('secret123');
      expect(resourceCaptures[1]).toMatchObject({
        level: 'error',
        tags: {
          error_source: 'resource_load',
          resource_tag: 'script',
        },
      });
    } finally {
      for (const el of elements) el.remove();
      window.fetch = origFetch;
      resetBrowserObservabilityForTests();
      if (prevHref) happyDomCtrl?.setURL(prevHref);
    }
  });
});
