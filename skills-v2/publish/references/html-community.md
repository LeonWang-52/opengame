# Standalone HTML Cloud Deploy & Community Publishing

Use this guide when the user wants to upload or publish standalone HTML (a single `.html` file, static folder, `.zip` archive, or generated HTML deliverable) to get a shareable cloud link and optionally list it in the public HTML Community.

## 1. Input Acceptance & Packaging

1. Confirm the HTML entry file (`index.html` or root `.html`/`.htm`) and ensure relative assets stay inside the package without hidden credential files or broken external paths. Both local paths (file, folder, or `.zip`) and remote inline payloads (HTML string, base64 `.zip`, or file map) are supported, and unreferenced files are automatically pruned before cloud upload so only HTML-referenced assets are deployed.
2. Collect optional discovery metadata: title, short description, category (`games`, `web-apps`, `decks-reports`, `tools-dashboards`, `motion-3d`, or `other`), tags, and whether others may remix it.

## 2. Cloud Deployment & Moderation Boundary

1. **Direct share link first:** Publishing to Cloud generates an immediate HTTPS share URL and analytics tracking.
2. **Community visibility requires moderation:** When the user chooses to submit the published link to the HTML Community, clearly tell them that:
   - Their direct share URL is active immediately and can be shared right away.
   - Their community submission is recorded in pending status and stays hidden from the public community feed until approved in the dedicated moderation system.
3. **Approval & sign-in guardrails:** Never bypass user confirmation prompts or sign-in requirements. If sign-in or explicit publish approval is required, surface the handoff URL and wait for confirmation.
4. **Personal Profile Hub:** Remind the user they can inspect all published links, view/like/remix metrics, moderation status, and saved creations from their Profile page or via the profile listing command.
