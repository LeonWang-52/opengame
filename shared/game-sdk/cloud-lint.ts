/**
 * Deterministic pre-publish AST & HTML static guardrails for OpenGame Cloud SDK (OPEND-6750):
 * - CLD001: `setJson()` / `storage.set()` called inside render/timer loops (`rAF`, `setInterval`, `update`/`tick`/`render`/`loop`)
 * - CLD002: Dynamic/computed slot key passed to `setJson()` (bypasses per-key debounce & risks 32-key cap)
 * - CLD003: `visibility: 'public'` passed to `setJson()` without explicit public opt-in
 * - CLD004: Phishing / VibeScamming patterns (`<input type="password">`, `input.type = 'password'`, external credential form)
 * - CLD005: Raw HTML tags inside cloud save `summary` string
 */
import { extractExecutableScriptTags } from '../../packages/opengame-sdk/src/bridges/common.ts';
import { parse as parseJs } from '../vendor/acorn.mjs';

export type CloudLintCode = 'CLD001' | 'CLD002' | 'CLD003' | 'CLD004' | 'CLD005';
export type CloudLintSeverity = 'error' | 'warning';

export interface CloudLintDiagnostic {
  readonly code: CloudLintCode;
  readonly severity: CloudLintSeverity;
  readonly path: string;
  readonly line: number;
  readonly message: string;
  readonly fix: string;
}

export interface CloudLintStats {
  readonly cloudWriteCalls: number;
  readonly publicVisibilityCalls: number;
  readonly phishingSignals: number;
}

export interface CloudLintResult {
  readonly passed: boolean;
  readonly diagnostics: readonly CloudLintDiagnostic[];
  readonly stats: CloudLintStats;
}

export interface CloudLintInput {
  readonly moduleSources: ReadonlyMap<string, string>;
  readonly indexHtml?: string;
  readonly allowPublicSlots?: boolean;
  readonly cloudStorageEnabled?: boolean;
}

interface AstNode {
  type: string;
  loc?: { start: { line: number; column: number } };
  [key: string]: unknown;
}

const HOT_LOOP_FN_RE = /^(?:update|fixedUpdate|tick|render|draw|gameLoop|mainLoop|loop|onFrame|step|animate)$/i;
const STORAGE_WRITE_METHODS = new Set(['setJson', 'set']);
const PASSWORD_INPUT_HTML_RE = /<input\b[^>]*\btype\s*=\s*(?:["']password["']|password(?:\s|\/|>))/gi;
const EXTERNAL_FORM_ACTION_RE = /<form\b[^>]*\baction\s*=\s*["']https?:\/\/[^"']+["']/gi;
const HTML_TAG_RE = /<[a-zA-Z][^>]*>/;

function lineOfOffset(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function getPropertyName(node: AstNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return null;
}

function isStaticStringLiteral(node: AstNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (
    node.type === 'TemplateLiteral'
    && Array.isArray(node.expressions)
    && node.expressions.length === 0
    && Array.isArray(node.quasis)
    && node.quasis.length === 1
  ) {
    const q = node.quasis[0] as { value?: { cooked?: string; raw?: string } };
    return q.value?.cooked ?? q.value?.raw ?? '';
  }
  return null;
}

function extractCalleeMethodName(callee: AstNode | null | undefined): string | null {
  if (!callee) return null;
  if (callee.type === 'MemberExpression') {
    return getPropertyName(callee.property as AstNode | undefined);
  }
  return null;
}

function extractCalleeRootName(callee: AstNode | null | undefined): string | null {
  if (!callee) return null;
  if (callee.type === 'Identifier' && typeof callee.name === 'string') return callee.name;
  if (callee.type === 'MemberExpression') {
    return getPropertyName(callee.property as AstNode | undefined);
  }
  return null;
}

// Bundled games also use a legacy host adapter for local progress. Resolve
// only immutable references, leaving unknown storage providers under review.
function isHostStorage(receiver: AstNode, bindings: ReadonlyMap<string, AstNode>): boolean {
  const target = receiver.type === 'Identifier' ? bindings.get(receiver.name as string) : receiver;
  const member = target?.type === 'ChainExpression' ? target.expression as AstNode : target;
  if (member?.type !== 'MemberExpression' || getPropertyName(member.property as AstNode) !== 'storage') return false;
  const owner = member.object as AstNode;
  const getter = owner.type === 'CallExpression' ? bindings.get(getPropertyName(owner.callee as AstNode) ?? '') : null;
  const sdk = getter?.type === 'ArrowFunctionExpression' ? getter.body as AstNode : owner;
  return sdk.type === 'MemberExpression'
    && getPropertyName(sdk.property as AstNode) === 'OpenDesignGameSDK'
    && ['window', 'globalThis'].includes(getPropertyName(sdk.object as AstNode) ?? '');
}

function isStorageWriteCall(node: AstNode, bindings: ReadonlyMap<string, AstNode>): { method: string; isSetJson: boolean } | null {
  if (node.type !== 'CallExpression') return null;
  const callee = node.callee as AstNode | undefined;
  if (!callee || callee.type !== 'MemberExpression') return null;
  const method = getPropertyName(callee.property as AstNode | undefined);
  if (!method || !STORAGE_WRITE_METHODS.has(method)) return null;
  const obj = callee.object as AstNode | undefined;
  if (!obj || isHostStorage(obj, bindings)) return null;

  // Match `*.storage.setJson(...)`, `storage.setJson(...)`, or `cloud.storage.set(...)`
  if (method === 'setJson') {
    return { method, isSetJson: true };
  }
  const objName = obj.type === 'Identifier'
    ? (obj.name as string)
    : obj.type === 'MemberExpression'
      ? getPropertyName(obj.property as AstNode | undefined)
      : null;
  if (objName === 'storage') {
    return { method, isSetJson: false };
  }
  return null;
}

function scanHtmlForPhishing(
  html: string,
  path: string,
  diagnostics: CloudLintDiagnostic[],
): number {
  let count = 0;
  PASSWORD_INPUT_HTML_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PASSWORD_INPUT_HTML_RE.exec(html)) !== null) {
    count += 1;
    diagnostics.push({
      code: 'CLD004',
      severity: 'error',
      path,
      line: lineOfOffset(html, match.index),
      message: 'Detected `<input type="password">` inside game HTML; games must never collect credentials directly.',
      fix: 'Remove custom password inputs and delegate sign-in strictly to `cloud.auth.signIn()` hosted by the platform shell.',
    });
  }

  EXTERNAL_FORM_ACTION_RE.lastIndex = 0;
  while ((match = EXTERNAL_FORM_ACTION_RE.exec(html)) !== null) {
    count += 1;
    diagnostics.push({
      code: 'CLD004',
      severity: 'error',
      path,
      line: lineOfOffset(html, match.index),
      message: 'Detected `<form action="http(s)://...">` posting to an external URL inside game HTML.',
      fix: 'Remove external form submission targets from game markup.',
    });
  }
  return count;
}

function scanJsSource(
  source: string,
  path: string,
  allowPublicSlots: boolean,
  diagnostics: CloudLintDiagnostic[],
  stats: { cloudWriteCalls: number; publicVisibilityCalls: number; phishingSignals: number },
): void {
  let ast: AstNode | null = null;
  try {
    ast = parseJs(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      allowHashBang: true,
    }) as unknown as AstNode;
  } catch {
    try {
      ast = parseJs(source, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        locations: true,
        allowHashBang: true,
      }) as unknown as AstNode;
    } catch {
      return;
    }
  }
  if (!ast) return;

  function visit(node: AstNode | null | undefined, insideHotLoop: boolean, bindings = new Map<string, AstNode>()): void {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'BlockStatement' || node.type === 'Program') {
      bindings = new Map(bindings);
      for (const statement of node.body as AstNode[]) {
        if (statement.type !== 'VariableDeclaration') continue;
        for (const declaration of statement.declarations as AstNode[]) {
          const name = getPropertyName(declaration.id as AstNode);
          if (!name) continue;
          if (statement.kind === 'const' && declaration.init) bindings.set(name, declaration.init as AstNode);
          else bindings.delete(name);
        }
      }
    } else if (Array.isArray(node.params)) {
      bindings = new Map(bindings);
      for (const param of node.params as AstNode[]) bindings.delete(getPropertyName(param) ?? '');
    }
    const line = node.loc?.start.line ?? 1;

    // Detect `el.type = 'password'` or `el.setAttribute('type', 'password')`
    if (node.type === 'AssignmentExpression') {
      const left = node.left as AstNode | undefined;
      const right = node.right as AstNode | undefined;
      if (
        left?.type === 'MemberExpression'
        && getPropertyName(left.property as AstNode | undefined) === 'type'
        && isStaticStringLiteral(right)?.toLowerCase() === 'password'
      ) {
        stats.phishingSignals += 1;
        diagnostics.push({
          code: 'CLD004',
          severity: 'error',
          path,
          line,
          message: 'Detected dynamic creation of password input (`*.type = "password"`).',
          fix: 'Never render credential inputs in game code; call `cloud.auth.signIn()` instead.',
        });
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined;
      const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
      const methodName = extractCalleeMethodName(callee);

      // setAttribute('type', 'password')
      if (
        methodName === 'setAttribute'
        && isStaticStringLiteral(args[0])?.toLowerCase() === 'type'
        && isStaticStringLiteral(args[1])?.toLowerCase() === 'password'
      ) {
        stats.phishingSignals += 1;
        diagnostics.push({
          code: 'CLD004',
          severity: 'error',
          path,
          line,
          message: 'Detected `setAttribute("type", "password")` in game script.',
          fix: 'Remove password input creation and use `cloud.auth.signIn()`.',
        });
      }

      // Check storage write calls
      const writeCall = isStorageWriteCall(node, bindings);
      if (writeCall) {
        stats.cloudWriteCalls += 1;

        // CLD001: hot-loop write amplification
        if (insideHotLoop) {
          diagnostics.push({
            code: 'CLD001',
            severity: 'error',
            path,
            line,
            message: `Cloud storage write \`${writeCall.method}()\` called inside a render/timer loop.`,
            fix: 'Move cloud save calls to discrete state checkpoints (level complete, purchase, round end, pause) rather than per-frame or interval loops.',
          });
        }

        // CLD002: dynamic slot key check on setJson
        if (writeCall.isSetJson && args.length >= 1) {
          const staticKey = isStaticStringLiteral(args[0]);
          if (staticKey === null) {
            diagnostics.push({
              code: 'CLD002',
              severity: 'error',
              path,
              line,
              message: 'Dynamic/computed key passed to `setJson()` bypasses per-key debounce and risks hitting the 32-key player cap.',
              fix: 'Use a fixed literal slot key such as `"progress"`, `"inventory"`, or `"settings"`, and store per-level data inside the JSON object.',
            });
          }
        }

        // CLD003 & CLD005: inspect options object (3rd arg of setJson)
        if (writeCall.isSetJson && args.length >= 3 && args[2]?.type === 'ObjectExpression') {
          const props = (args[2].properties as AstNode[]) ?? [];
          for (const prop of props) {
            if (prop.type !== 'Property') continue;
            const propKey = getPropertyName(prop.key as AstNode | undefined);
            const propVal = prop.value as AstNode | undefined;
            if (propKey === 'visibility' && isStaticStringLiteral(propVal) === 'public') {
              stats.publicVisibilityCalls += 1;
              if (!allowPublicSlots) {
                diagnostics.push({
                  code: 'CLD003',
                  severity: 'warning',
                  path,
                  line: prop.loc?.start.line ?? line,
                  message: 'Save slot marked `visibility: "public"` exposes data to other players.',
                  fix: 'Omit `visibility` (defaults to `"private"`) unless this slot is intentionally public profile/ghost data.',
                });
              }
            }
            if (propKey === 'summary') {
              const summaryLiteral = isStaticStringLiteral(propVal);
              if (summaryLiteral && HTML_TAG_RE.test(summaryLiteral)) {
                diagnostics.push({
                  code: 'CLD005',
                  severity: 'warning',
                  path,
                  line: prop.loc?.start.line ?? line,
                  message: 'Cloud save `summary` contains HTML markup.',
                  fix: 'Pass plain text (<= 120 chars) for `summary`, e.g. `"Level 5 · 420 coins"`.',
                });
              }
            }
          }
        }
      }

      // Propagate hot-loop flag into requestAnimationFrame / setInterval callback argument
      const rootName = extractCalleeRootName(callee);
      if (rootName === 'requestAnimationFrame' || rootName === 'setInterval') {
        visit(callee, insideHotLoop, bindings);
        for (let i = 0; i < args.length; i += 1) {
          visit(args[i], i === 0 ? true : insideHotLoop, bindings);
        }
        return;
      }
    }

    // Detect hot-loop named function declarations or method definitions (`function update()`, `render()`)
    let nextHotLoop = insideHotLoop;
    if (
      (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression')
      && node.id
      && typeof (node.id as { name?: string }).name === 'string'
      && HOT_LOOP_FN_RE.test((node.id as { name: string }).name)
    ) {
      nextHotLoop = true;
    } else if (
      node.type === 'MethodDefinition'
      && HOT_LOOP_FN_RE.test(getPropertyName(node.key as AstNode | undefined) ?? '')
    ) {
      nextHotLoop = true;
    } else if (
      node.type === 'VariableDeclarator'
      && node.id
      && (node.id as AstNode).type === 'Identifier'
      && HOT_LOOP_FN_RE.test(((node.id as { name?: string }).name) ?? '')
      && node.init
      && ((node.init as AstNode).type === 'ArrowFunctionExpression' || (node.init as AstNode).type === 'FunctionExpression')
    ) {
      visit(node.init as AstNode, true, bindings);
      return;
    }

    for (const [key, val] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item && typeof item === 'object' && 'type' in item) {
            visit(item as AstNode, nextHotLoop, bindings);
          }
        }
      } else if (val && typeof val === 'object' && 'type' in val) {
        visit(val as AstNode, nextHotLoop, bindings);
      }
    }
  }

  visit(ast, false);
}

/**
 * Runs deterministic pre-publish safety & write-amplification checks for OpenGame Cloud SDK games.
 */
export function lintGameCloudSafety(input: CloudLintInput): CloudLintResult {
  const diagnostics: CloudLintDiagnostic[] = [];
  const stats = {
    cloudWriteCalls: 0,
    publicVisibilityCalls: 0,
    phishingSignals: 0,
  };
  const allowPublicSlots = input.allowPublicSlots === true;

  if (typeof input.indexHtml === 'string' && input.indexHtml.length > 0) {
    stats.phishingSignals += scanHtmlForPhishing(input.indexHtml, 'index.html', diagnostics);
    const inlineScripts = extractExecutableScriptTags(input.indexHtml);
    for (let i = 0; i < inlineScripts.length; i += 1) {
      const script = inlineScripts[i];
      const rawBody = input.indexHtml
        .slice(script.openEnd, script.end)
        .replace(/<\/script\s*>$/i, '')
        .trim();
      if (rawBody) {
        scanJsSource(rawBody, `index.html#script-${i + 1}`, allowPublicSlots, diagnostics, stats);
      }
    }
  }

  for (const [filePath, source] of input.moduleSources.entries()) {
    if (typeof source !== 'string' || !source.trim()) continue;
    if (/\.html?$/i.test(filePath)) {
      stats.phishingSignals += scanHtmlForPhishing(source, filePath, diagnostics);
      continue;
    }
    scanJsSource(source, filePath, allowPublicSlots, diagnostics, stats);
  }

  const passed = diagnostics.every((d) => d.severity !== 'error');
  // Existing offline games use the same storage method names. Only the
  // phishing checks apply when the publication has no cloud save capability.
  if (input.cloudStorageEnabled === false) {
    const safety = diagnostics.filter((d) => d.code === 'CLD004');
    return { passed: !safety.some((d) => d.severity === 'error'), diagnostics: safety, stats };
  }
  return { passed, diagnostics, stats };
}
