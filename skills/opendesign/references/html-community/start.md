# HTML Cloud Deploy & HTML Community Workflow

Deploy any standalone HTML file, multi-file static directory, ZIP bundle, or Studio project to OpenDesign Cloud to get an instant shareable HTTPS link, and optionally submit it to the public HTML Community (visible publicly after moderation approval).

## 1. One-Click Cloud Deploy (Instant Share Link)

Use `opendesign_publish` with `target="cloud_web"` and `action="publish"`.

- **Standalone HTML file or folder**:
  ```json
  {
    "tool": "opendesign_publish",
    "arguments": {
      "target": "cloud_web",
      "action": "publish",
      "params": {
        "targetKind": "html",
        "sourcePath": "/abs/path/to/index.html",
        "title": "My Interactive Demo"
      }
    }
  }
  ```
- **ZIP archive, multi-file bundle, or raw HTML string (local or remote cloud MCP)**:
  - Local workspace: pass `params.sourcePath` (single `.html` file, static directory, or `.zip`) or `params.zipPath` (absolute `.zip` path).
  - Remote / cloud Streamable HTTP MCP (`/mcp`): pass `params.htmlContent` (inline UTF-8 HTML), `params.zipBase64` (base64-encoded `.zip` archive), or `params.files` (`[{ path, contentBase64 }]`).
  - **Automatic pre-deploy dependency tree-shaking**: folders, `files`, and ZIP archives are automatically analyzed from the entry HTML (following CSS, JS modules/imports, SVG, WebManifest, GLTF, JSON, and linked pages); unreferenced files are pruned before cloud deployment for maximum efficiency.
- **Existing Studio project**: pass `studio="game"|"design"|"motion"` and `projectId`.
- **Deploy + Submit to HTML Community in one call**: add `publishToCommunity: true` along with optional `category` (`"games" | "web-apps" | "decks-reports" | "tools-dashboards" | "motion-3d" | "other"`), `description`, `tags`, and `allowRemix`.

### Approval & Auth Contract
- If `opendesign_publish` returns `PUBLISH_APPROVAL_REQUIRED` with `approvalUrl`, show `approvalUrl` to the user and retry with `params.approvalId` after confirmation.
- If signed out (`OPENDESIGN_SIGN_IN_REQUIRED` / `settingsHandoff`), guide the user to sign in using the returned settings link—never instruct them to self-host.
- When `publishToCommunity: true` is set, the direct share link (`url`) works immediately, while the community feed listing enters `pending` moderation status until approved.

## 2. Manage Community Submissions & Personal Published Links

Use `opendesign_publish` with `target="html_community"`:
- **List user profile, metrics & all published links**: `action="list"` (returns live cloud URLs, play/view counts, and moderation statuses).
- **Submit an existing cloud deployment to community**: `action="submit"` with `params: { targetKind, targetId, title, category, description, tags, allowRemix }` (or `params: { submissionId }`).
- **Check submission status**: `action="status"` with optional `params: { submissionId }`.
- **Withdraw from community**: `action="withdraw"` with `params: { submissionId }`.
- Note: Community submissions are recorded as `pending` in storage and stay hidden from the public community feed until reviewed and approved in the dedicated moderation system.

## 3. Browse Personalized HTML Community Recommendations

Use `opendesign_catalog` with `kind="html_community"`:
```json
{
  "tool": "opendesign_catalog",
  "arguments": {
    "kind": "html_community",
    "action": "search",
    "category": "tools-dashboards",
    "query": "chart",
    "limit": 12
  }
}
```
Use `action="get"` with `id` to read item details, comments, and remix prompt metadata before creating a customized version in Game, Design, or Motion Studio.
