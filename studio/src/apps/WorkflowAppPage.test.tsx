// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_APPS,
  DRAMA_AD_MODEL_PRESETS,
  workflowAppsApiPath,
  workflowAssetContentPath,
  type WorkflowAppRunRecord,
} from '../../../shared/workflow-apps';
import { I18nProvider } from '../i18n/I18n';
import { invalidateGatewayCache } from '../motion/gatewayClient';
import { dispatchPrivateAccountChanged } from '../motion/swrCache';
import { WorkflowAppPage } from './WorkflowAppPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function makeSampleRun(overrides: Partial<WorkflowAppRunRecord> = {}): WorkflowAppRunRecord {
  const now = new Date().toISOString();
  return {
    runId: 'run_test_001',
    batchId: 'batch_test_01',
    appSlug: 'drama-ad',
    workspaceId: 'ws-1',
    userId: 'user-1',
    title: 'Alien & Crispy Yam Chips',
    mode: 'confirm_turnaround',
    status: 'awaiting_confirmation',
    currentStep: 'confirm_turnaround',
    input: { title: 'Alien & Crispy Yam Chips', script: 'Girl: Test\nAlien: Ready', modelPresetId: 'seedance25' },
    state: {
      steps: [
        { id: 'plan', label: 'Script breakdown & storyboard', kind: 'llm', status: 'succeeded', summary: '2 characters · 6 shots' },
        { id: 'turnaround', label: 'Character turnaround sheet', kind: 'image', status: 'succeeded', summary: 'Turnaround V1 ready' },
        { id: 'confirm_turnaround', label: 'Confirm turnaround sheet', kind: 'checkpoint', status: 'awaiting_confirmation' },
      ],
      turnaround: {
        version: 1,
        prompt: '3:2 sheet',
        status: 'succeeded',
        url: workflowAssetContentPath('a1', 'v1'),
        versions: [{ version: 1, prompt: '3:2 sheet', url: workflowAssetContentPath('a1', 'v1'), createdAt: now }],
      },
      outputs: {
        turnaround: {
          slot: 'turnaround',
          label: 'Turnaround V1',
          kind: 'image',
          mimeType: 'image/png',
          url: workflowAssetContentPath('a1', 'v1'),
        },
        subtitles: {
          slot: 'subtitles',
          label: 'Subtitles',
          kind: 'subtitle',
          mimeType: 'text/plain',
          url: workflowAppsApiPath('/drama-ad/runs/run_test_001/artifacts/subtitles'),
        },
      },
      traces: [
        {
          id: 'trace_1',
          stepId: 'plan',
          operation: 'atomic_llm',
          model: 'deepseek-v3',
          requestId: 'run_test_001:llm_plan',
          status: 'succeeded',
          startedAt: now,
        },
      ],
    },
    errorMessage: null,
    creditsCharged: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  invalidateGatewayCache();
  vi.restoreAllMocks();
});

const dramaRunsPath = workflowAppsApiPath('/drama-ad/runs');
const confirmPath = `${dramaRunsPath}/run_test_001/confirm`;
const queue = () => container.querySelector('section[aria-label="24h Production Queue"]');
const stage = () => container.querySelector('section[aria-label="Stage & Delivery"]');

async function enterDialogue(editor: HTMLTextAreaElement, dialogue: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, dialogue);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function button(text: string, scope: Element = container) {
  const match = Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
  expect(match, text).toBeDefined();
  return match!;
}

function withFinalVideo(run: WorkflowAppRunRecord): WorkflowAppRunRecord {
  const url = workflowAssetContentPath(run.runId, 'final');
  return {
    ...run,
    status: 'succeeded',
    currentStep: 'completed',
    state: {
      ...run.state,
      outputs: {
        ...run.state.outputs,
        final: { slot: 'final', label: 'Final Video', kind: 'video', mimeType: 'video/mp4', url },
      },
    },
  };
}

async function renderWorkbench(
  initialRuns: WorkflowAppRunRecord[] = [],
  intercept?: (url: string) => Promise<Response> | Response | undefined,
) {
  const server = { runs: initialRuns };
  const requests = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const response = intercept?.(url);
    if (response) return response;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url === workflowAppsApiPath() && method === 'GET') {
      return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
    }
    if (url === workflowAppsApiPath('/drama-ad/bootstrap') && method === 'GET') {
      return Response.json({
        bootstrap: {
          workspaceId: 'ws-1',
          userId: 'user-1',
          role: 'owner',
          concurrencyLimit: 3,
          activeRuns: server.runs.filter((run) => run.status === 'running').length,
          todayCompleted: 4,
          modelPresets: DRAMA_AD_MODEL_PRESETS,
        },
      });
    }
    if (url.startsWith(`${dramaRunsPath}?`) && method === 'GET') {
      return Response.json({ runs: server.runs });
    }
    if (url === dramaRunsPath && method === 'POST') {
      const createdRun = makeSampleRun();
      server.runs.unshift(createdRun);
      return Response.json({ batchId: createdRun.batchId, runs: [createdRun] }, { status: 201 });
    }
    if (url === confirmPath && method === 'POST') {
      const run = makeSampleRun({ status: 'running', currentStep: 'shots' });
      server.runs = server.runs.map((r) => (r.runId === run.runId ? run : r));
      return Response.json({ run });
    }
    return Response.json({ error: `Unexpected ${method} ${url}` }, { status: 404 });
  });
  vi.stubGlobal('fetch', requests);
  await act(async () => {
    root.render(
      <I18nProvider>
        <WorkflowAppPage slug="drama-ad" />
      </I18nProvider>,
    );
  });
  return { requests, server };
}

describe('WorkflowAppPage (Feed Drama Ad Workbench)', () => {
  it('starts with one blank script and keeps the queue and review closed until requested', async () => {
    const { requests } = await renderWorkbench();
    const intake = container.querySelector('section[aria-label="Script Intake"]')!;
    const editor = intake.querySelector('textarea')!;
    const submit = button('Generate turnarounds & queue');
    expect(intake.querySelectorAll('[aria-label^="Select script "]')).toHaveLength(1);
    expect(intake.textContent).not.toContain('4 samples');
    expect(editor.value).toBe('');
    expect(submit.disabled).toBe(true);
    expect(button('24h Queue').getAttribute('aria-expanded')).toBe('false');
    expect(queue()).toBeNull();
    expect(stage()).toBeNull();

    const dialogue = 'Girl: Test\nAlien: Ready';
    await enterDialogue(editor, dialogue);
    expect(intake.textContent).toContain('$0.04');
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    const request = requests.mock.calls.find(([url, init]) => url === dramaRunsPath && init?.method === 'POST');
    expect(JSON.parse(String(request?.[1]?.body)).items).toMatchObject([{ script: dialogue }]);
    expect(button('24h Queue').getAttribute('aria-expanded')).toBe('true');
    expect(queue()?.textContent).toContain('Approve all');
    expect(stage()).toBeNull();

    await act(async () => button('24h Queue').click());
    expect(queue()).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('section[aria-label="Script Intake"] textarea')?.value).toBe(dialogue);

    await act(async () => button('24h Queue').click());
    await act(async () => button('Alien & Crispy Yam Chips', queue()!).click());
    expect(stage()?.textContent).toContain('Alien & Crispy Yam Chips');
    await act(async () => button('Confirm turnaround & render 6 videos', stage()!).click());
    expect(requests).toHaveBeenCalledWith(confirmPath, expect.objectContaining({ method: 'POST' }));
  });

  it('keeps a manually opened task on cast review while planning finishes', async () => {
    const queued = makeSampleRun({ status: 'queued', currentStep: 'plan' });
    const { server } = await renderWorkbench([queued]);
    await act(async () => button('24h Queue').click());
    await act(async () => button(queued.title, queue()!).click());
    server.runs = [makeSampleRun()];
    await act(async () => queue()!.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click());
    expect(stage()?.textContent).toContain('Confirm turnaround & render 6 videos');
  });

  it('opens the final video once for a newly completed personal run while the queue stays closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const mine = makeSampleRun({ status: 'running', currentStep: 'shots' });
    const teammate = { ...mine, runId: 'team', userId: 'user-2' };
    const noVideo = { ...mine, runId: 'no-video' };
    const history = withFinalVideo({ ...mine, runId: 'history' });
    const { server, requests } = await renderWorkbench([history, teammate, noVideo, mine]);
    const poll = async () => {
      requests.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(2200); });
      expect(requests).toHaveBeenCalledWith(expect.stringContaining(`${dramaRunsPath}?`), expect.anything());
      expect(requests).not.toHaveBeenCalledWith(workflowAppsApiPath('/drama-ad/bootstrap'), expect.anything());
    };
    expect(queue()).toBeNull();
    expect(stage()).toBeNull();

    server.runs = [history, withFinalVideo(teammate), { ...noVideo, status: 'succeeded' }, mine];
    await poll();
    expect(stage()).toBeNull();

    server.runs = [history, withFinalVideo(teammate), withFinalVideo(mine)];
    await poll();
    expect(queue()).toBeNull();
    expect(stage()?.querySelector('video')?.getAttribute('src')).toBe(workflowAssetContentPath(mine.runId, 'final'));

    await act(async () => stage()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(stage()).toBeNull();
    await act(async () => button('24h Queue').click());
    await act(async () => queue()!.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click());
    expect(stage()).toBeNull();
  });

  it('submits an ordinary catalog image and video when the preferred image requires signup funding', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const createdRun = makeSampleRun();
    const appsRoot = workflowAppsApiPath();
    const dramaRunsPath = workflowAppsApiPath('/drama-ad/runs');
    const dramaBootstrapPath = workflowAppsApiPath('/drama-ad/bootstrap');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();

        if (url === appsRoot && method === 'GET') {
          return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
        }
        if (url === dramaBootstrapPath && method === 'GET') {
          return Response.json({
            bootstrap: {
              workspaceId: 'ws-1',
              userId: 'user-1',
              role: 'owner',
              concurrencyLimit: 3,
              activeRuns: 0,
              todayCompleted: 0,
              modelPresets: DRAMA_AD_MODEL_PRESETS,
            },
          });
        }
        if (url.startsWith(`${dramaRunsPath}?`) && method === 'GET') {
          return Response.json({ runs: [] });
        }
        if (url.includes('/models/capabilities') || url.includes('/models/status')) {
          return Response.json({
            providers: [
              {
                id: 'opendesign',
                label: 'OpenDesign',
                enabled: true,
                configured: true,
                available: true,
                credentialSource: 'environment',
                verification: 'verified',
                reason: 'Ready',
                plan: 'pro',
                mediaEntitlement: 'not-included',
                signupGrantState: 'active',
                entitledModelIds: ['opendesign:seedream-5.0-flash', 'opendesign:ordinary', 'opendesign:magi-2'],
                signupGrantOnlyModelIds: ['opendesign:seedream-5.0-flash'],
              },
            ],
            agents: [],
            routes: {},
            capabilities: [],
          });
        }
        if ((url.includes('/models/catalog') || /\/models(?:\?|$)/.test(url)) && method === 'GET') {
          return Response.json({
            mode: 'opendesign',
            models: [
              {
                id: 'opendesign:seedream-5.0-flash',
                provider: 'opendesign',
                modelId: 'seedream-5.0-flash',
                label: 'Seedream 5.0 Flash',
                modality: 'image',
                source: 'live',
                mode: 'text-to-image',
              },
              {
                id: 'opendesign:ordinary',
                provider: 'opendesign',
                modelId: 'ordinary',
                label: 'Ordinary Image',
                modality: 'image',
                source: 'live',
                mode: 'text-to-image',
              },
              {
                id: 'opendesign:magi-2',
                provider: 'opendesign',
                modelId: 'magi-2',
                label: 'Magi 2',
                modality: 'video',
                source: 'live',
                mode: 'text-to-video',
              },
            ],
          });
        }
        if (url === dramaRunsPath && method === 'POST') {
          postedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return Response.json({ batchId: 'batch_picker_01', runs: [createdRun] }, { status: 201 });
        }
        return Response.json({}, { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkflowAppPage slug="drama-ad" />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.textContent).toContain('Turnaround image model');
    expect(container.textContent).toContain('Ordinary Image');
    expect(container.textContent).toContain('Magi 2');

    const editor = container.querySelector<HTMLTextAreaElement>('section[aria-label="Script Intake"] textarea')!;
    await enterDialogue(editor, createdRun.input.script!);
    const submitButton = button('Generate turnarounds & queue');
    expect(submitButton.disabled).toBe(false);
    await act(async () => submitButton.click());

    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0].imageModel).toBe('ordinary');
    expect(postedBodies[0].videoModel).toBe('magi-2');
  });

  it('renders real per-shot stage, percentage, and blended top progress bar for running clips', async () => {
    const runningRun = makeSampleRun({
      status: 'running',
      currentStep: 'shots',
      state: {
        ...makeSampleRun().state,
        shots: [
          {
            index: 1,
            slot: 'shot_01',
            label: 'Clip 01',
            version: 1,
            durationSec: 5,
            dialogue: 'Line 1',
            visualPrompt: 'Prompt 1',
            status: 'succeeded',
            progress: 100,
            stage: 'completed',
            url: workflowAssetContentPath('s1', 'v1'),
          },
          {
            index: 2,
            slot: 'shot_02',
            label: 'Clip 02',
            version: 1,
            durationSec: 5,
            dialogue: 'Line 2',
            visualPrompt: 'Prompt 2',
            status: 'running',
            progress: 62,
            stage: 'generating',
          },
          {
            index: 3,
            slot: 'shot_03',
            label: 'Clip 03',
            version: 1,
            durationSec: 5,
            dialogue: 'Line 3',
            visualPrompt: 'Prompt 3',
            status: 'running',
            progress: 25,
            stage: 'submitted',
          },
        ],
      },
    });
    const appsRoot = workflowAppsApiPath();
    const dramaBootstrapPath = workflowAppsApiPath('/drama-ad/bootstrap');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === appsRoot) return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
        if (url === dramaBootstrapPath) {
          return Response.json({
            bootstrap: {
              workspaceId: 'ws-1',
              userId: 'user-1',
              role: 'owner',
              concurrencyLimit: 3,
              activeRuns: 1,
              todayCompleted: 0,
              modelPresets: DRAMA_AD_MODEL_PRESETS,
            },
          });
        }
        if (url.startsWith(`${dramaRunsPath}?`)) return Response.json({ runs: [runningRun] });
        return Response.json({}, { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkflowAppPage slug="drama-ad" />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    await act(async () => button('24h Queue').click());
    await act(async () => button('Alien & Crispy Yam Chips', queue()!).click());
    await act(async () => {
      const shotsTab = Array.from(stage()!.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
        el.textContent?.includes('Shots'),
      );
      expect(shotsTab).toBeDefined();
      shotsTab!.click();
    });

    const stageText = stage()!.textContent ?? '';
    expect(stageText).toContain('Rendering video...');
    expect(stageText).toContain('62%');
    expect(stageText).toContain('Waiting for cloud GPU...');
    expect(stageText).toContain('25%');
    // Blended aggregate: round((100 + 62 + 25) / 3) = 62%
    const summaryPct = stage()!.querySelector('.od-wa-shots-progress-head .od-wa-mono')?.textContent;
    expect(summaryPct).toBe('62%');
    const shotFills = Array.from(stage()!.querySelectorAll<HTMLElement>('.od-wa-shot-progress .od-wa-q-bar-fill'));
    expect(shotFills.map((el) => el.style.width)).toEqual(['62%', '25%']);
    // Completed clip 1 renders an inline video preview right in the shot card
    const shotVideo = stage()!.querySelector<HTMLVideoElement>('.od-wa-shot-preview video');
    expect(shotVideo?.getAttribute('src')).toBe(workflowAssetContentPath('s1', 'v1'));

    // Switching back to Delivery must NOT fall back to turnaround image on the Final Video tab
    await act(async () => {
      const deliveryTab = Array.from(stage()!.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
        el.textContent?.includes('Delivery'),
      );
      expect(deliveryTab).toBeDefined();
      deliveryTab!.click();
    });
    expect(stage()!.querySelector('.od-wa-cinema-viewport img')).toBeNull();
  });

  it('auto-clears the 401 login banner and reloads bootstrap + runs after silent sign-in', async () => {
    let authenticated = false;
    const sampleRun = makeSampleRun();
    const bootstrapPath = workflowAppsApiPath('/drama-ad/bootstrap');
    const requests = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === workflowAppsApiPath() && method === 'GET') {
        return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
      }
      if (url === bootstrapPath && method === 'GET') {
        if (!authenticated) {
          return Response.json({ code: 'UNAUTHORIZED', error: 'Sign in required' }, { status: 401 });
        }
        return Response.json({
          bootstrap: {
            workspaceId: 'ws-1',
            userId: 'user-1',
            role: 'owner',
            concurrencyLimit: 4,
            activeRuns: 0,
            todayCompleted: 2,
            modelPresets: DRAMA_AD_MODEL_PRESETS,
          },
        });
      }
      if (url.startsWith(`${dramaRunsPath}?`) && method === 'GET') {
        if (!authenticated) {
          return Response.json({ code: 'UNAUTHORIZED', error: 'Sign in required' }, { status: 401 });
        }
        return Response.json({ runs: [sampleRun] });
      }
      return Response.json({}, { status: 200 });
    });
    vi.stubGlobal('fetch', requests);

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkflowAppPage slug="drama-ad" />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(container.querySelector('.od-wa-notice-auth')?.textContent).toContain('Sign in to OpenDesign');

    authenticated = true;
    requests.mockClear();
    await act(async () => {
      dispatchPrivateAccountChanged(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.querySelector('.od-wa-notice-auth')).toBeNull();
    expect(requests).toHaveBeenCalledWith(bootstrapPath, expect.anything());
    expect(requests).toHaveBeenCalledWith(expect.stringContaining(`${dramaRunsPath}?`), expect.anything());
    expect(container.querySelector('.od-wa-slot-pill')?.textContent).toContain('0/4');
    await act(async () => button('24h Queue').click());
    expect(queue()?.textContent).toContain('Alien & Crispy Yam Chips');
  });

  it.each(['apps', 'bootstrap'])('ignores a late guest %s 401 after the signed-in queue loads', async endpoint => {
    const target = endpoint === 'apps' ? workflowAppsApiPath() : workflowAppsApiPath('/drama-ad/bootstrap');
    let signedIn = false;
    let finish!: (response: Response) => void;
    const stale = new Promise<Response>(resolve => { finish = resolve; });
    const unauthorized = () => Response.json({ error: 'Sign in required' }, { status: 401 });
    const run = makeSampleRun();
    await renderWorkbench([run], url => {
      if (signedIn || !url.startsWith(workflowAppsApiPath())) return;
      return url === target ? stale : unauthorized();
    });
    expect(container.querySelector('.od-wa-notice-auth')).toBeTruthy();
    await act(async () => button('24h Queue').click());
    signedIn = true;
    await act(async () => { dispatchPrivateAccountChanged(false); });
    expect(queue()?.textContent).toContain(run.title);
    expect(container.querySelector('.od-wa-notice-auth')).toBeNull();
    await act(async () => finish(unauthorized()));
    expect(container.querySelector('.od-wa-notice-auth')).toBeNull();
    expect(queue()?.textContent).toContain(run.title);
  });

  it('populates pricing comparison rows from live catalog, labels close as Close, and uses layout-agnostic queue empty copy', async () => {
    const bootstrapPath = workflowAppsApiPath('/drama-ad/bootstrap');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === workflowAppsApiPath() && method === 'GET') {
          return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
        }
        if (url === bootstrapPath && method === 'GET') {
          return Response.json({
            bootstrap: {
              workspaceId: 'ws-1',
              userId: 'user-1',
              role: 'owner',
              concurrencyLimit: 3,
              activeRuns: 0,
              todayCompleted: 0,
              modelPresets: DRAMA_AD_MODEL_PRESETS,
            },
          });
        }
        if (url.startsWith(`${dramaRunsPath}?`) && method === 'GET') {
          return Response.json({ runs: [] });
        }
        if (url.includes('/models/capabilities') || url.includes('/models/status')) {
          return Response.json({
            providers: [{ id: 'opendesign', label: 'OpenDesign', enabled: true, configured: true, available: true, credentialSource: 'environment', verification: 'verified', reason: 'Ready', plan: 'pro', mediaEntitlement: 'included' }],
            agents: [],
            routes: {},
            capabilities: [],
          });
        }
        if ((url.includes('/models/catalog') || /\/models(?:\?|$)/.test(url)) && method === 'GET') {
          return Response.json({
            mode: 'opendesign',
            models: [
              { id: 'opendesign:magi-2', provider: 'opendesign', modelId: 'magi-2', label: 'Magi 2 Live', modality: 'video', source: 'live', mode: 'text-to-video', recommendedCapabilities: ['high_quality'] },
              { id: 'opendesign:flash', provider: 'opendesign', modelId: 'doubao-seedance-2-5-flash-261115', label: 'Seedance 2.5 Flash', modality: 'video', source: 'live', mode: 'text-to-video' },
              { id: 'opendesign:wan-2.7', provider: 'opendesign', modelId: 'wan-2.7', label: 'Wan 2.7 Live', modality: 'video', source: 'live', mode: 'text-to-video', description: 'Balanced cinematic motion' },
            ],
          });
        }
        return Response.json({}, { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkflowAppPage slug="drama-ad" />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    await act(async () => button('24h Queue').click());
    const emptyText = queue()?.textContent ?? '';
    expect(emptyText).toContain('Add or import scripts in Script Intake to queue a 24h cloud batch.');
    expect(emptyText).not.toContain('on the left');

    await act(async () => button('Compare pricing').click());
    const dialog = document.querySelector('[aria-label="Compare pricing"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('Magi 2 Live');
    expect(dialog.textContent).toContain('Wan 2.7 Live');
    expect(dialog.textContent).toContain('Balanced cinematic motion');
    const row = (label: string) => Array.from(dialog.querySelectorAll('tbody tr'))
      .find(tr => tr.textContent?.includes(label))?.textContent;
    expect(row('Seedance 2.5 Flash')).toContain('$0.30');
    expect(row('Magi 2 Live')).toContain('$0.68');
    expect(row('Wan 2.7 Live')).toContain('Estimate unavailable');
    expect(row('Wan 2.7 Live')).not.toContain('$');
    const footerBtn = dialog.querySelector('.od-wa-modal-ft button')!;
    expect(footerBtn.textContent?.trim()).toBe('Close');
  });

  it('sends confirmed account and workspace headers and preserves scripts without retrying on 409 session conflict (OPEND-9002)', async () => {
    let conflictMode: 'owner' | 'workspace' = 'owner';
    const { requests } = await renderWorkbench([], (url) => {
      if (url === dramaRunsPath) {
        if (conflictMode === 'owner') {
          return Response.json(
            {
              code: 'DRAFT_OWNER_MISMATCH',
              error: 'The signed-in account changed.',
              current: { user: 'user-2', workspace: 'ws-1', label: 'bob@example.com' },
            },
            { status: 409 },
          );
        }
        return Response.json(
          {
            code: 'DRAFT_WORKSPACE_MISMATCH',
            error: 'Your workspace changed.',
            current: { user: 'user-1', workspace: 'ws-2', label: 'alice@example.com' },
          },
          { status: 409 },
        );
      }
      return undefined;
    });

    const intake = container.querySelector('section[aria-label="Script Intake"]')!;
    const editor = intake.querySelector('textarea')!;
    const dialogue = 'Host: Do not lose this script on account switch.';
    await enterDialogue(editor, dialogue);

    requests.mockClear();
    await act(async () => button('Generate turnarounds & queue').click());

    const postCalls = requests.mock.calls.filter(([url, init]) => url === dramaRunsPath && init?.method === 'POST');
    expect(postCalls).toHaveLength(1);
    const headers = postCalls[0]?.[1]?.headers as Record<string, string>;
    expect(headers['x-studio-draft-state']).toBe('owned');
    expect(headers['x-studio-draft-user-id']).toBe('user-1');
    expect(headers['x-studio-draft-workspace-id']).toBe('ws-1');

    // Script draft stays intact, queue stays closed, and localized conflict toast is shown without auto-retry.
    expect(editor.value).toBe(dialogue);
    expect(queue()).toBeNull();
    expect(document.body.textContent).toContain('Account switched to bob@example.com. Refresh the page before submitting; your scripts have been kept.');

    // Workspace switch 409 also preserves scripts and shows workspace refresh toast without retrying.
    conflictMode = 'workspace';
    requests.mockClear();
    await act(async () => button('Generate turnarounds & queue').click());

    const wsPostCalls = requests.mock.calls.filter(([url, init]) => url === dramaRunsPath && init?.method === 'POST');
    expect(wsPostCalls).toHaveLength(1);
    expect(editor.value).toBe(dialogue);
    expect(document.body.textContent).toContain('Your workspace changed. Refresh the page before submitting; your scripts have been kept.');
  });

  it('keeps draft session owner pinned across cross-tab account refresh so old drafts are not billed to the new account (OPEND-9002)', async () => {
    let activeUser = 'user-1';
    const { requests } = await renderWorkbench([], (url) => {
      if (url === workflowAppsApiPath('/drama-ad/bootstrap')) {
        return Response.json({
          bootstrap: {
            workspaceId: 'ws-1',
            userId: activeUser,
            role: 'owner',
            concurrencyLimit: 3,
            activeRuns: 0,
            todayCompleted: 0,
            modelPresets: DRAMA_AD_MODEL_PRESETS,
          },
        });
      }
      if (url === dramaRunsPath) {
        return undefined;
      }
      return undefined;
    });

    const intake = container.querySelector('section[aria-label="Script Intake"]')!;
    const editor = intake.querySelector('textarea')!;
    const dialogue = 'Host: Authored while signed in as user-1.';
    await enterDialogue(editor, dialogue);

    // Simulate cross-tab account switch: another tab signs in as user-2 and triggers a workspace reload.
    activeUser = 'user-2';
    await act(async () => {
      dispatchPrivateAccountChanged();
      await Promise.resolve();
    });

    // Confirm bootstrap refreshed to user-2 in the background.
    expect(
      requests.mock.calls.filter(([url]) => url === workflowAppsApiPath('/drama-ad/bootstrap')).length,
    ).toBeGreaterThanOrEqual(2);

    // Submitting the still-authored draft must keep sending user-1 as the draft owner, never user-2.
    requests.mockClear();
    await act(async () => button('Generate turnarounds & queue').click());

    const postCalls = requests.mock.calls.filter(([url, init]) => url === dramaRunsPath && init?.method === 'POST');
    expect(postCalls).toHaveLength(1);
    const headers = postCalls[0]?.[1]?.headers as Record<string, string>;
    expect(headers['x-studio-draft-state']).toBe('owned');
    expect(headers['x-studio-draft-user-id']).toBe('user-1');
    expect(headers['x-studio-draft-workspace-id']).toBe('ws-1');

    // Clearing the draft releases the old owner pin so a brand-new script authored under user-2 binds to user-2.
    await enterDialogue(editor, '');
    await enterDialogue(editor, 'Host: Brand-new script under user-2.');
    requests.mockClear();
    await act(async () => button('Generate turnarounds & queue').click());

    const freshPostCalls = requests.mock.calls.filter(([url, init]) => url === dramaRunsPath && init?.method === 'POST');
    expect(freshPostCalls).toHaveLength(1);
    const freshHeaders = freshPostCalls[0]?.[1]?.headers as Record<string, string>;
    expect(freshHeaders['x-studio-draft-user-id']).toBe('user-2');
    expect(freshHeaders['x-studio-draft-workspace-id']).toBe('ws-1');
  });
});
