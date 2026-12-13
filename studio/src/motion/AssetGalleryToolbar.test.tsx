// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssetGalleryToolbar } from './AssetGalleryToolbar';
import { useAssetBrowser } from './AssetBrowser';
import { assetRequest } from './assetClient';
import { invalidateAssetListCache } from './assetCache';
import { assetSourceLabel } from '../../../shared/asset-library';

let cloud = false;
vi.mock('../i18n/I18n', () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock('./assetClient', () => ({ assetRequest: vi.fn() }));
vi.mock('../utils/cloudRuntime', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/cloudRuntime')>(),
  useCloudDisklessMode: () => cloud,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, container: HTMLDivElement;
function Harness() {
  const browser = useAssetBrowser({ kind: 'all' });
  return <AssetGalleryToolbar browser={browser} onKindChange={() => {}} />;
}
beforeEach(() => {
  cloud = false;
  invalidateAssetListCache();
  vi.mocked(assetRequest).mockReset();
  vi.mocked(assetRequest).mockResolvedValue({ assets: [], total: 0, nextOffset: null });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const sourceButton = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.getAttribute('aria-label') === 'Source')!;
async function openSourceMenu() {
  await act(async () => { await root.render(<Harness />); });
  await act(async () => sourceButton().click());
  return [...document.querySelectorAll<HTMLElement>('[role=menuitemradio]')];
}

it('keeps the game source out of the local library filter', async () => {
  expect((await openSourceMenu()).map(node => node.textContent)).toEqual(['All sources', 'AI generated', 'Local upload']);
});

it.each([
  ['From games', 'game'],
  ['Rendered export', 'render'],
])('filters the cloud library by %s', async (label, source) => {
  cloud = true;
  const options = await openSourceMenu();
  expect(options.map(node => node.textContent)).toEqual(['All sources', 'AI generated', 'Local upload', 'From games', 'Rendered export']);
  await act(async () => options.find(node => node.textContent === label)!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const lists = vi.mocked(assetRequest).mock.calls.map(([args]) => args).filter(args => args.action === 'list');
  expect(lists.at(-1)).toMatchObject({ source, trash: false });
  expect(sourceButton().textContent).toBe(label);
});

it('lists cloud exports saved to the library from the source filter and distinguishes GIFs from videos', async () => {
  cloud = true;
  const options = await openSourceMenu();
  expect(assetSourceLabel('render', 'image/gif')).toBe('Rendered GIF');
  expect(assetSourceLabel('render', 'video/mp4')).toBe('Rendered video');
  await act(async () => options.find(node => node.textContent === 'Rendered export')!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const lists = vi.mocked(assetRequest).mock.calls.map(([args]) => args).filter(args => args.action === 'list');
  expect(lists.at(-1)).toMatchObject({ source: 'render', trash: false });
  expect(sourceButton().textContent).toBe('Rendered export');
});
