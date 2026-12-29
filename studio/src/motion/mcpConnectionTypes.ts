import type { ReactNode } from 'react';
import type * as tracking from './pageTracking';
import type { SiteFooterNavigation } from './SiteFooter';
import type { WorkspaceChrome } from './WorkspaceChromeContext';
import type { WorkspacePage } from './workspacePageRouting';

export interface McpConnectionPageProps {
  openLibrary: WorkspaceChrome['openLibrary'];
  openProviders: (provider?: string) => void;
  previewsEnabled?: boolean;
  route?: WorkspacePage;
  onRouteChange?: (patch: Partial<WorkspacePage>) => void;
  entry?: tracking.McpEntry;
  hasProject?: boolean;
  projectId?: string;
  breadcrumb?: ReactNode;
  inSettings?: boolean;
  footerNav?: SiteFooterNavigation;
}
