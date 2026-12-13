// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readZipEntries } from '../../../../shared/browser-zip';
import type { HtmlCommunityItem } from '../../../../shared/html-community';
import { I18nProvider } from '../../i18n/I18n';
import { HtmlCommunityUploadDialog } from './HtmlCommunityUploadDialog';
import { htmlCommunityClient } from './htmlCommunityClient';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDeployedItem(): HtmlCommunityItem {
  return {
    id: 'sub-html-demo-123456',
    slug: 'ceremony-orbit-demo',
    title: 'Ceremony Orbit Demo',
    description: 'Interactive launch widget',
    category: 'web-apps',
    tags: ['interactive', 'demo'],
    sourceKind: 'user-published',
    deploymentMode: 'cloud',
    shareUrl: 'https://open-design.app/artifact/proj-1/slug-1',
    previewUrl: '/motion-api/html-community/preview/html-demo/index.html',
    coverUrl: null,
    authorId: 'creator-1',
    authorName: 'Creator',
    authorHandle: '@creator',
    authorAvatar: null,
    visibility: 'public',
    moderationStatus: 'pending',
    moderationReason: null,
    reviewedAt: null,
    allowRemix: true,
    qualityScore: 90,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
    publishedAt: 1_750_000_000_000,
    stats: {
      views: 0,
      plays: 0,
      likes: 0,
      remixes: 0,
      comments: 0,
      shares: 0,
      reactions: {},
    },
    webPublish: {
      targetKind: 'html',
      targetId: 'html-demo',
      slug: 'slug-1',
      version: 1,
      status: 'published',
      totalBytes: 1024,
      fileCount: 1,
    },
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('HtmlCommunityUploadDialog ceremony and launch choreography', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboardWrite },
      configurable: true,
    });
    vi.spyOn(htmlCommunityClient, 'fetchWorkspaceProjects').mockResolvedValue({ projects: [] });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it('animates step connector, launches full-viewport confetti, and activates share momentum on Copy link', async () => {
    vi.spyOn(htmlCommunityClient, 'uploadAndDeploy').mockResolvedValue({
      item: makeDeployedItem(),
      deployment: null,
      notice: 'Deployed to cloud. Live share link is active now; community listing is pending moderation review.',
    });

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    try {
      await act(async () => {
        root = createRoot(container);
        root.render(
          <I18nProvider locale="en">
            <HtmlCommunityUploadDialog
              open
              onClose={() => {}}
              onUploaded={() => {}}
              onOpenProfile={() => {}}
            />
          </I18nProvider>,
        );
        await flushMicrotasks();
      });

      // Step 1 shows radar-wrapped drop medallion
      expect(document.body.querySelector('.om-html-drop-medallion-wrap')).not.toBeNull();

      // Switch to Paste HTML and advance to Step 2
      const pasteTab = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Paste HTML'));
      expect(pasteTab).toBeDefined();
      await act(async () => {
        pasteTab!.click();
        await flushMicrotasks();
      });

      const sampleBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Load sample page'));
      expect(sampleBtn).toBeDefined();
      await act(async () => {
        sampleBtn!.click();
        await flushMicrotasks();
      });

      const continueBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Continue to Publish'));
      expect(continueBtn).toBeDefined();
      await act(async () => {
        continueBtn!.click();
        await flushMicrotasks();
      });

      // Step 2: first stepper connector fills and full-viewport micro confetti canvas mounts
      const filledConnectors = document.body.querySelectorAll('.om-html-upload-step-line-fill[data-filled="true"]');
      expect(filledConnectors.length).toBe(1);
      expect(document.body.querySelector('canvas.om-html-confetti-viewport[data-mode="micro"]')).not.toBeNull();

      // Publish & reach Step 3 celebration
      const publishBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Publish & Get Link'));
      expect(publishBtn).toBeDefined();
      await act(async () => {
        publishBtn!.click();
        await new Promise(resolve => setTimeout(resolve, 60));
        await flushMicrotasks(12);
      });

      // Step 3 celebration renders full-viewport celebrate confetti, sheen, Save QR, and unshared momentum prompt
      expect(document.body.querySelector('canvas.om-html-confetti-viewport[data-mode="celebrate"]')).not.toBeNull();
      expect(document.body.querySelector('.om-html-cover-sheen')).not.toBeNull();
      expect(document.body.querySelector('.om-html-live-beacon')).not.toBeNull();

      const saveQrBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Save QR'));
      expect(saveQrBtn).toBeDefined();

      const momentum = document.body.querySelector('.om-html-share-momentum');
      expect(momentum).not.toBeNull();
      expect(momentum!.getAttribute('data-shared')).toBeNull();

      // Clicking Copy link triggers clipboard write, updates momentum banner, and fires share confetti
      const copyBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Copy link'));
      expect(copyBtn).toBeDefined();
      await act(async () => {
        copyBtn!.click();
        await flushMicrotasks();
      });

      expect(clipboardWrite).toHaveBeenCalledWith('https://open-design.app/artifact/proj-1/slug-1');
      expect(momentum!.getAttribute('data-shared')).toBe('true');
      expect(momentum!.textContent).toContain('Link copied!');
      expect(document.body.querySelector('canvas.om-html-confetti-viewport[data-mode="share"]')).not.toBeNull();

      // Pop confetti button fires full celebrate burst again
      const popBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Pop confetti'));
      expect(popBtn).toBeDefined();
      await act(async () => {
        popBtn!.click();
        await flushMicrotasks();
      });
      expect(document.body.querySelector('canvas.om-html-confetti-viewport[data-mode="celebrate"]')).not.toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('prunes unreferenced folder assets in Step 2 and uploads a deflated ZIP of referenced files only', async () => {
    const uploadSpy = vi.spyOn(htmlCommunityClient, 'uploadAndDeploy').mockResolvedValue({
      item: makeDeployedItem(),
      deployment: null,
      notice: 'Deployed to cloud. Live share link is active now; community listing is pending moderation review.',
    });

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    const initialFiles = [
      Object.defineProperty(
        new File(['<!doctype html><title>Pruned Folder</title><script src="./app.js"></script>'], 'index.html', { type: 'text/html' }),
        'webkitRelativePath',
        { value: 'site/index.html' },
      ),
      Object.defineProperty(
        new File(['console.log("used");'], 'app.js', { type: 'text/javascript' }),
        'webkitRelativePath',
        { value: 'site/app.js' },
      ),
      Object.defineProperty(
        new File([new Uint8Array(2048)], 'unused.png', { type: 'image/png' }),
        'webkitRelativePath',
        { value: 'site/unused.png' },
      ),
      Object.defineProperty(
        new File(['# Docs'], 'README.md', { type: 'text/markdown' }),
        'webkitRelativePath',
        { value: 'site/README.md' },
      ),
    ];

    try {
      await act(async () => {
        root = createRoot(container);
        root.render(
          <I18nProvider locale="en">
            <HtmlCommunityUploadDialog
              open
              initialFiles={initialFiles}
              onClose={() => {}}
              onUploaded={() => {}}
              onOpenProfile={() => {}}
            />
          </I18nProvider>,
        );
        await new Promise(resolve => setTimeout(resolve, 40));
        await flushMicrotasks(12);
      });

      const summaryText = document.body.textContent ?? '';
      expect(summaryText).toContain('Smart package: kept 2 of 4 files');
      expect(summaryText).toContain('skipped 2 unused');
      expect(summaryText).toContain('unused.png');
      expect(summaryText).toContain('README.md');

      const publishBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('Publish & Get Link'));
      expect(publishBtn).toBeDefined();
      await act(async () => {
        publishBtn!.click();
        await new Promise(resolve => setTimeout(resolve, 60));
        await flushMicrotasks(12);
      });

      expect(uploadSpy).toHaveBeenCalledTimes(1);
      const sentPayload = uploadSpy.mock.calls[0]![0];
      expect(sentPayload.mode).toBe('zip');
      expect(typeof sentPayload.zipBase64).toBe('string');

      const zipBin = Uint8Array.from(atob(sentPayload.zipBase64!), c => c.charCodeAt(0));
      const unpacked = await readZipEntries(zipBin);
      expect([...unpacked.keys()].sort()).toEqual(['app.js', 'index.html']);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
