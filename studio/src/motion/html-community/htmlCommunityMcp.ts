import { manualConnection, setupPrompt, type IntegrationInfo } from '../../../../shared/integration';
import { buildRemoteMcpConfigs, MCP_HTTP_PATH, type McpHttpStatus } from '../../../../shared/mcp-http';

export type HtmlMcpTabId = 'remote' | 'prompt' | 'local' | 'cli';

export function resolveHtmlMcpEndpoint(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
): string {
  if (status?.publicEndpoint) return status.publicEndpoint;
  if (info?.httpTransport?.url) return info.httpTransport.url;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${MCP_HTTP_PATH}`;
  }
  return `https://apps.open-design.ai${MCP_HTTP_PATH}`;
}

export function buildHtmlCommunityFullInstruction(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
  locale: string,
): string {
  const endpoint = resolveHtmlMcpEndpoint(info, status);
  const isZh = locale.toLowerCase().startsWith('zh');
  const language: 'zh-CN' | 'en' = isZh ? 'zh-CN' : 'en';
  const bootstrap = setupPrompt(info, 'mcp', language);

  if (isZh) {
    return [
      `请接入 OpenDesign / OpenMotion 全局 MCP（支持云端 Streamable HTTP 与本地连接）并协助我部署和分享 HTML 作品。`,
      ``,
      `## 1. 连接 MCP 服务`,
      `- 云端 / 远程 Streamable HTTP MCP 端点：${endpoint}（如开启鉴权，请在 MCP 设置中签发 admin 权限 Bearer Token）`,
      `- 如使用本地 MCP，请按以下全局接入指引检查并验证连接：`,
      bootstrap,
      ``,
      `## 2. 阅读官方工作流规范`,
      `调用工具前先读取工作流资源：opendesign://workflow/html-community/start`,
      ``,
      `## 3. 一键云部署与社区投稿（支持自动依赖裁剪打包）`,
      `- 调用 opendesign_publish(target="cloud_web", action="publish", params={ ... })：`,
      `  - targetKind: "html"`,
      `  - 本地文件/目录/ZIP：传 sourcePath（单 HTML、静态文件夹或 .zip）或 zipPath`,
      `  - 远程云端 MCP 调用：直接传 htmlContent（HTML 源码）、zipBase64（Base64 ZIP）或 files（[{ path, contentBase64 }]）`,
      `  - 系统会在部署前自动分析 HTML 依赖图（CSS/JS/模块/图片/字体/SVG/GLTF/JSON），仅打包 HTML 实际引用的文件，自动剔除冗余文件`,
      `  - 可选元数据：title、description、category（"games" | "web-apps" | "decks-reports" | "tools-dashboards" | "motion-3d" | "other"）、tags、allowRemix`,
      `  - 同步投稿到社区：设 publishToCommunity: true（直链立即生效；社区记录为待审核状态，审核通过前不展示在公开社区）`,
      ``,
      `## 4. 管理我的分享链接与探索社区`,
      `- 查看我的全部已发布链接与数据：opendesign_publish(target="html_community", action="list")`,
      `- 将已有云部署投稿到社区：opendesign_publish(target="html_community", action="submit", params={ targetKind, targetId, title, category, description, tags, allowRemix })`,
      `- 撤回社区投稿：opendesign_publish(target="html_community", action="withdraw", params={ submissionId })`,
      `- 检索社区作品与详情：opendesign_catalog(kind="html_community", action="search", query="...", category="...", limit=12) 与 action="get"`,
      ``,
      `## 5. 授权与安全约定`,
      `- 如返回 PUBLISH_APPROVAL_REQUIRED 与 approvalUrl，请把链接展示给我确认后再携带 params.approvalId 重试；如提示未登录，请通过返回的 settingsHandoff 引导登录，切勿跳过确认。`,
      `- 准备就绪后请询问我要部署的 HTML 文件、目录、ZIP 或源码内容。`,
    ].join('\n');
  }

  return [
    `Connect to the global OpenDesign / OpenMotion MCP server (cloud Streamable HTTP or local stdio) and help me deploy and share HTML creations.`,
    ``,
    `## 1. Connect to Global MCP`,
    `- Remote / Cloud Streamable HTTP endpoint: ${endpoint} (when auth is enabled, issue an admin-scoped Bearer token in MCP Settings)`,
    `- For a local installation, follow the global connection instructions:`,
    bootstrap,
    ``,
    `## 2. Read the Official Workflow Guide`,
    `Read the workflow resource first: opendesign://workflow/html-community/start`,
    ``,
    `## 3. Deploy HTML to Cloud & Optional Community Submission (Auto Tree-Shaking)`,
    `- Call opendesign_publish(target="cloud_web", action="publish", params={ ... }):`,
    `  - targetKind: "html"`,
    `  - Local workspace: pass sourcePath (single .html, static folder, or .zip) or zipPath`,
    `  - Remote cloud MCP (/mcp): pass htmlContent (UTF-8 HTML), zipBase64 (base64 .zip), or files ([{ path, contentBase64 }])`,
    `  - Dependency tree-shaking runs automatically before upload: only files referenced by the entry HTML (CSS, JS/ESM, images, fonts, SVG, GLTF, JSON) are packaged; unreferenced files are stripped`,
    `  - Optional metadata: title, description, category ("games" | "web-apps" | "decks-reports" | "tools-dashboards" | "motion-3d" | "other"), tags, allowRemix`,
    `  - Submit to community: set publishToCommunity: true (the direct cloud share link is live immediately; community submissions are recorded as pending and stay hidden from the public feed until approved)`,
    ``,
    `## 4. Manage Published Links & Browse HTML Community`,
    `- List my published links and metrics: opendesign_publish(target="html_community", action="list")`,
    `- Submit an existing deployment to community: opendesign_publish(target="html_community", action="submit", params={ targetKind, targetId, title, category, description, tags, allowRemix })`,
    `- Withdraw a community submission: opendesign_publish(target="html_community", action="withdraw", params={ submissionId })`,
    `- Search and inspect community works: opendesign_catalog(kind="html_community", action="search", query="...", category="...", limit=12) and action="get"`,
    ``,
    `## 5. Approval & Sign-In Guardrails`,
    `- If PUBLISH_APPROVAL_REQUIRED is returned with approvalUrl, show it to me and retry with params.approvalId after confirmation. If sign-in is required, guide me via settingsHandoff without bypassing confirmation.`,
    `- Once connected, ask me for the HTML file, folder, ZIP archive, or markup I want to deploy.`,
  ].join('\n');
}

export function buildHtmlCommunityMcpSnippets(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
  locale: string,
): {
  endpoint: string;
  authRequired: boolean;
  remote: string;
  prompt: string;
  local: string;
  cli: string;
} {
  const endpoint = resolveHtmlMcpEndpoint(info, status);
  const authRequired = status?.authRequired ?? info?.httpTransport?.authRequired ?? false;
  const remoteConfigs = status?.configs ?? buildRemoteMcpConfigs(endpoint);
  const language: 'zh-CN' | 'en' = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';

  const remote = [
    remoteConfigs.streamableHttpJson,
    '',
    '# Claude Code (Remote Streamable HTTP)',
    remoteConfigs.claudeCli,
  ].join('\n');

  const local = info
    ? manualConnection(info, 'mcp', language).trim()
    : JSON.stringify(
        {
          mcpServers: {
            openmotion: {
              type: 'stdio',
              command: 'npx',
              args: ['-y', '@openmotion/app', 'mcp'],
            },
          },
        },
        null,
        2,
      );

  const cli = [
    '# Deploy a single HTML file, folder, or ZIP (auto prunes unreferenced files)',
    'npx @openmotion/app deploy ./index.html --title "Interactive App" --community',
    'npx @openmotion/app deploy ./dist --category web-apps --tags demo,interactive --community',
    'npx @openmotion/app deploy ./bundle.zip --community',
    '',
    '# Inspect your published links or search the community',
    'npx @openmotion/app profile',
    'npx @openmotion/app community',
    '',
    '# Connect Claude Code directly to this Remote MCP endpoint',
    remoteConfigs.claudeCli,
  ].join('\n');

  return {
    endpoint,
    authRequired,
    remote,
    prompt: buildHtmlCommunityFullInstruction(info, status, locale),
    local,
    cli,
  };
}
