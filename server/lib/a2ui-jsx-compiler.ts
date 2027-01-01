import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_VERSION,
  type A2UIComponent,
  type A2UIMessage,
  SURFACE_ID_RE,
  containsHtmlOrScript,
  isValidJsonPointer,
  validateA2UIComponent,
  validateA2UIMessage,
} from "./a2ui"
import {
  A2UI_CATALOG_2_0_COMPONENTS,
  A2UI_COMPANION_CATALOG_2_0,
  A2UI_V2_PHASE1_COMPONENTS,
  DISALLOWED_STYLE_PROPS,
  containsRawColorValue,
  isSupportedCatalogId,
} from "./a2ui-catalog-v2"

// Pure TypeScript static JSX -> typed A2UI v2 compiler.
// Zero eval, zero new Function, zero untrusted JS execution.

export interface JsxCompileDiagnostic {
  code: string
  message: string
  line: number
  col: number
}

export interface JsxCompileOptions {
  surfaceId?: string
  catalogId?: string
  dataModel?: Record<string, unknown>
}

export type JsxCompileResult =
  | {
      ok: true
      surfaceId: string
      catalogId: string
      components: A2UIComponent[]
      dataModel: Record<string, unknown>
      messages: A2UIMessage[]
    }
  | { ok: false; diagnostics: JsxCompileDiagnostic[] }

const ALLOWED_TAGS = new Set<string>(A2UI_CATALOG_2_0_COMPONENTS)
const V2_ONLY_TAGS = new Set<string>(A2UI_V2_PHASE1_COMPONENTS)
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])
const EVENT_HANDLER_RE = /^on[A-Z][A-Za-z0-9]*$|^on(?:click|change|input|submit|focus|blur|keydown|keyup|mouseover|error|load)$/

const COMMON_PROPS = new Set(["id", "when", "each"])
const COMPONENT_ALLOWED_PROPS: Record<string, ReadonlySet<string>> = {
  Card: new Set([...COMMON_PROPS, "variant"]),
  Column: new Set([...COMMON_PROPS]),
  Row: new Set([...COMMON_PROPS]),
  Divider: new Set([...COMMON_PROPS]),
  Text: new Set([...COMMON_PROPS, "text", "variant", "tone"]),
  Badge: new Set([...COMMON_PROPS, "text", "tone"]),
  Button: new Set([...COMMON_PROPS, "label", "variant", "tone", "action", "disabled"]),
  CheckBox: new Set([...COMMON_PROPS, "label", "value", "checked", "disabled"]),
  ChoicePicker: new Set([...COMMON_PROPS, "label", "options", "value", "multiple", "disabled"]),
  TextField: new Set([...COMMON_PROPS, "label", "value", "placeholder", "disabled"]),
  Grid: new Set([...COMMON_PROPS, "columns", "gap"]),
  Metric: new Set([...COMMON_PROPS, "label", "value", "delta", "sublabel", "tone", "variant", "rows", "tabular"]),
  Callout: new Set([...COMMON_PROPS, "title", "text", "tone", "icon"]),
  Disclosure: new Set([...COMMON_PROPS, "label", "summary", "defaultOpen", "openPath"]),
  DataTable: new Set([...COMMON_PROPS, "columns", "rows", "rowKey", "selectable", "selectionPath", "sortable", "sortPath", "density", "emptyText"]),
  Tabs: new Set([...COMMON_PROPS, "tabs", "activePath", "defaultTab"]),
}

interface AstElement {
  kind: "element"
  tag: string
  props: Array<{ name: string; value: unknown; line: number; col: number }>
  children: AstChild[]
  line: number
  col: number
}

interface AstText {
  kind: "text"
  value: string
  line: number
  col: number
}

interface AstExprChild {
  kind: "expr"
  value: unknown
  line: number
  col: number
}

type AstChild = AstElement | AstText | AstExprChild

class ParseAbort extends Error {
  constructor(public diag: JsxCompileDiagnostic) {
    super(diag.message)
  }
}

class StrictJsxParser {
  pos = 0
  line = 1
  col = 1

  constructor(private readonly src: string) {}

  private fail(code: string, message: string, line = this.line, col = this.col): never {
    throw new ParseAbort({ code, message, line, col })
  }

  private peek(offset = 0): string { return this.src[this.pos + offset] ?? "" }
  private eof(): boolean { return this.pos >= this.src.length }
  private advance(): string {
    const ch = this.src[this.pos++] ?? ""
    if (ch === "\n") { this.line++; this.col = 1 } else { this.col++ }
    return ch
  }

  private skipWs(): void {
    while (!this.eof()) {
      const ch = this.peek()
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") this.advance()
      else if (ch === "/" && this.peek(1) === "/") { while (!this.eof() && this.peek() !== "\n") this.advance() }
      else if (ch === "/" && this.peek(1) === "*") {
        this.advance(); this.advance()
        while (!this.eof() && !(this.peek() === "*" && this.peek(1) === "/")) this.advance()
        if (!this.eof()) { this.advance(); this.advance() }
      } else break
    }
  }

  private readIdent(): string {
    const start = this.pos
    const first = this.peek()
    if (!/[A-Za-z_@]/.test(first)) this.fail("syntax_error", `Expected identifier, got "${first || "EOF"}"`)
    this.advance()
    while (!this.eof() && /[A-Za-z0-9_-]/.test(this.peek())) this.advance()
    return this.src.slice(start, this.pos)
  }

  private readString(): string {
    const quote = this.advance()
    const startLine = this.line
    const startCol = this.col
    let out = ""
    while (!this.eof()) {
      const ch = this.advance()
      if (ch === quote) return out
      if (ch === "\\") {
        if (this.eof()) this.fail("unterminated_string", "Unterminated escape sequence", startLine, startCol)
        const esc = this.advance()
        if (esc === "n") out += "\n"
        else if (esc === "r") out += "\r"
        else if (esc === "t") out += "\t"
        else if (esc === '"' || esc === "'" || esc === "\\") out += esc
        else out += esc
      } else {
        out += ch
      }
    }
    this.fail("unterminated_string", "Unterminated string literal", startLine, startCol)
  }

  /** Parse a strictly static expression (literals, arrays, plain objects, or `bind("/path")`). */
  private parseStaticExpr(): unknown {
    this.skipWs()
    const line = this.line
    const col = this.col
    const ch = this.peek()

    if (ch === '"' || ch === "'") return this.readString()
    if (ch === "`") this.fail("unsafe_expression", "Template literals are not allowed in strict A2UI JSX", line, col)

    if (ch === "[") {
      this.advance()
      const items: unknown[] = []
      this.skipWs()
      while (!this.eof() && this.peek() !== "]") {
        items.push(this.parseStaticExpr())
        this.skipWs()
        if (this.peek() === ",") {
          this.advance()
          this.skipWs()
        } else if (this.peek() !== "]") {
          this.fail("syntax_error", `Expected "," or "]" in array literal`)
        }
      }
      if (this.eof()) this.fail("syntax_error", "Unterminated array literal", line, col)
      this.advance()
      return items
    }

    if (ch === "{") {
      this.advance()
      const obj: Record<string, unknown> = {}
      this.skipWs()
      while (!this.eof() && this.peek() !== "}") {
        const kLine = this.line
        const kCol = this.col
        let key: string
        if (this.peek() === '"' || this.peek() === "'") {
          key = this.readString()
        } else if (/[A-Za-z_@]/.test(this.peek())) {
          key = this.readIdent()
        } else {
          this.fail("unsafe_expression", `Unsupported object property key near "${this.peek()}"`, kLine, kCol)
        }
        if (DANGEROUS_KEYS.has(key)) this.fail("unsafe_expression", `Disallowed property key "${key}"`, kLine, kCol)
        this.skipWs()
        if (this.peek() !== ":") this.fail("unsafe_expression", `Expected ":" after property "${key}"`, kLine, kCol)
        this.advance()
        obj[key] = this.parseStaticExpr()
        this.skipWs()
        if (this.peek() === ",") {
          this.advance()
          this.skipWs()
        } else if (this.peek() !== "}") {
          this.fail("syntax_error", `Expected "," or "}" in object literal`)
        }
      }
      if (this.eof()) this.fail("syntax_error", "Unterminated object literal", line, col)
      this.advance()
      return obj
    }

    if (ch === "-" || /[0-9]/.test(ch)) {
      const start = this.pos
      if (ch === "-") this.advance()
      while (!this.eof() && /[0-9]/.test(this.peek())) this.advance()
      if (this.peek() === ".") {
        this.advance()
        while (!this.eof() && /[0-9]/.test(this.peek())) this.advance()
      }
      const raw = this.src.slice(start, this.pos)
      const num = Number(raw)
      if (!Number.isFinite(num)) this.fail("syntax_error", `Invalid number "${raw}"`, line, col)
      return num
    }

    if (/[A-Za-z_]/.test(ch)) {
      const ident = this.readIdent()
      if (ident === "true") return true
      if (ident === "false") return false
      if (ident === "null") return null
      if (ident === "bind") {
        this.skipWs()
        if (this.peek() !== "(") this.fail("unsafe_expression", "bind requires a string pointer argument", line, col)
        this.advance()
        this.skipWs()
        if (this.peek() !== '"' && this.peek() !== "'") {
          this.fail("unsafe_expression", "bind() only accepts a static JSON Pointer string literal", line, col)
        }
        const ptr = this.readString()
        this.skipWs()
        if (this.peek() !== ")") this.fail("syntax_error", 'Expected ")" after bind() argument', line, col)
        this.advance()
        if (!isValidJsonPointer(ptr)) this.fail("invalid_json_pointer", `Invalid JSON pointer "${ptr}"`, line, col)
        return { "@path": ptr }
      }
      this.fail("unsafe_expression", `Unsupported dynamic identifier or expression "${ident}"`, line, col)
    }

    this.fail("unsafe_expression", `Unsupported expression token "${ch || "EOF"}"`, line, col)
  }

  private parseBracedExpr(): unknown {
    const line = this.line
    const col = this.col
    this.advance() // consume '{'
    const val = this.parseStaticExpr()
    this.skipWs()
    if (this.peek() !== "}") {
      this.fail("unsafe_expression", `Unexpected token "${this.peek() || "EOF"}" inside JSX expression`, this.line, this.col)
    }
    this.advance()
    if (val === undefined) this.fail("unsafe_expression", "Empty JSX expression", line, col)
    return val
  }

  parseRoot(): AstElement[] {
    this.skipWs()
    if (this.eof()) this.fail("empty_jsx", "JSX source is empty")
    if (this.peek() !== "<") this.fail("syntax_error", `Expected "<" at start of JSX`, this.line, this.col)
    if (this.peek(1) === ">") {
      // Fragment <>...</>
      this.advance()
      this.advance()
      const children = this.parseChildren("")
      this.skipWs()
      if (!this.eof()) this.fail("syntax_error", "Unexpected trailing tokens after JSX fragment")
      const elements = children.filter((c): c is AstElement => c.kind === "element")
      if (elements.length === 0) this.fail("empty_jsx", "JSX fragment must contain at least one component")
      return elements
    }
    const el = this.parseElement()
    this.skipWs()
    if (!this.eof()) this.fail("syntax_error", "Unexpected trailing content after root JSX element")
    return [el]
  }

  private parseElement(): AstElement {
    const line = this.line
    const col = this.col
    this.advance() // '<'
    const tag = this.readIdent()
    const props: Array<{ name: string; value: unknown; line: number; col: number }> = []

    while (!this.eof()) {
      this.skipWs()
      if (this.peek() === "/" && this.peek(1) === ">") {
        this.advance()
        this.advance()
        return { kind: "element", tag, props, children: [], line, col }
      }
      if (this.peek() === ">") {
        this.advance()
        break
      }
      const pLine = this.line
      const pCol = this.col
      const name = this.readIdent()
      this.skipWs()
      let value: unknown = true
      if (this.peek() === "=") {
        this.advance()
        this.skipWs()
        if (this.peek() === '"' || this.peek() === "'") value = this.readString()
        else if (this.peek() === "{") value = this.parseBracedExpr()
        else this.fail("syntax_error", `Expected string or {expr} for prop "${name}"`, pLine, pCol)
      }
      props.push({ name, value, line: pLine, col: pCol })
    }

    const children = this.parseChildren(tag)
    return { kind: "element", tag, props, children, line, col }
  }

  private parseChildren(closingTag: string): AstChild[] {
    const children: AstChild[] = []
    while (!this.eof()) {
      if (this.peek() === "<" && this.peek(1) === "/") {
        const cLine = this.line
        const cCol = this.col
        this.advance()
        this.advance()
        const endTag = closingTag === "" ? "" : this.readIdent()
        this.skipWs()
        if (this.peek() !== ">") this.fail("syntax_error", `Expected ">" in closing tag`, cLine, cCol)
        this.advance()
        if (endTag !== closingTag) {
          this.fail("mismatched_tag", `Expected closing tag </${closingTag}>, got </${endTag}>`, cLine, cCol)
        }
        return children
      }
      if (this.peek() === "<") {
        children.push(this.parseElement())
      } else if (this.peek() === "{") {
        const eLine = this.line
        const eCol = this.col
        const value = this.parseBracedExpr()
        children.push({ kind: "expr", value, line: eLine, col: eCol })
      } else {
        const tLine = this.line
        const tCol = this.col
        const start = this.pos
        while (!this.eof() && this.peek() !== "<" && this.peek() !== "{") this.advance()
        const raw = this.src.slice(start, this.pos).replace(/\s+/g, " ").trim()
        if (raw) children.push({ kind: "text", value: raw, line: tLine, col: tCol })
      }
    }
    this.fail("unclosed_tag", `Unclosed JSX tag <${closingTag || ""}>`)
  }
}

/**
 * Compile a strict JSX subset authoring allowlisted `companion_catalog_2_0` / `basic_catalog_1_0`
 * components into a typed, validated A2UI v2 surface payload (zero eval, zero raw HTML/CSS).
 */
export function compileJsxToA2UI(source: string, options: JsxCompileOptions = {}): JsxCompileResult {
  const surfaceId = (options.surfaceId ?? "jsx-surface-01").trim()
  if (!SURFACE_ID_RE.test(surfaceId)) {
    return { ok: false, diagnostics: [{ code: "invalid_surface_id", message: `Invalid surfaceId "${surfaceId}"`, line: 1, col: 1 }] }
  }
  if (options.catalogId !== undefined && !isSupportedCatalogId(options.catalogId.trim())) {
    return {
      ok: false,
      diagnostics: [{ code: "unsupported_catalog", message: `Unsupported catalogId "${options.catalogId}"`, line: 1, col: 1 }],
    }
  }
  const dataModel = options.dataModel ? structuredClone(options.dataModel) : {}
  if (containsHtmlOrScript(dataModel)) {
    return { ok: false, diagnostics: [{ code: "html_not_allowed", message: "HTML or script markup is not allowed in dataModel", line: 1, col: 1 }] }
  }

  let roots: AstElement[]
  try {
    roots = new StrictJsxParser(source).parseRoot()
  } catch (err) {
    if (err instanceof ParseAbort) return { ok: false, diagnostics: [err.diag] }
    return { ok: false, diagnostics: [{ code: "syntax_error", message: String((err as Error).message), line: 1, col: 1 }] }
  }

  const diagnostics: JsxCompileDiagnostic[] = []
  const components: A2UIComponent[] = []
  const usedIds = new Set<string>()
  let autoCounter = 0
  let usesV2 = options.catalogId === A2UI_COMPANION_CATALOG_2_0

  const nextId = (tag: string, explicit?: string): string => {
    if (explicit && !usedIds.has(explicit)) {
      usedIds.add(explicit)
      return explicit
    }
    let id = `${tag.toLowerCase()}_${++autoCounter}`
    while (usedIds.has(id)) id = `${tag.toLowerCase()}_${++autoCounter}`
    usedIds.add(id)
    return id
  }

  const lowerElement = (el: AstElement): string | null => {
    if (!ALLOWED_TAGS.has(el.tag)) {
      diagnostics.push({ code: "disallowed_tag", message: `Component <${el.tag}> is not in companion_catalog_2_0`, line: el.line, col: el.col })
      return null
    }
    if (V2_ONLY_TAGS.has(el.tag)) usesV2 = true
    const allowedProps = COMPONENT_ALLOWED_PROPS[el.tag] ?? COMMON_PROPS
    const rawComp: Record<string, unknown> = { component: el.tag }
    let explicitId: string | undefined

    for (const p of el.props) {
      if (DISALLOWED_STYLE_PROPS.has(p.name) || EVENT_HANDLER_RE.test(p.name)) {
        diagnostics.push({ code: "disallowed_prop", message: `Prop "${p.name}" is forbidden on <${el.tag}> (use semantic design tokens only)`, line: p.line, col: p.col })
        continue
      }
      if (!allowedProps.has(p.name)) {
        diagnostics.push({ code: "unknown_prop", message: `Unknown prop "${p.name}" on <${el.tag}>`, line: p.line, col: p.col })
        continue
      }
      if (containsHtmlOrScript(p.value)) {
        diagnostics.push({ code: "html_not_allowed", message: `HTML or script content is not allowed in prop "${p.name}"`, line: p.line, col: p.col })
        continue
      }
      if ((p.name === "tone" || p.name === "variant") && containsRawColorValue(p.value)) {
        diagnostics.push({ code: "raw_color_not_allowed", message: `Raw color value in "${p.name}" is not allowed; use a semantic tone token`, line: p.line, col: p.col })
        continue
      }
      if (p.name === "id") {
        if (typeof p.value !== "string" || !p.value.trim()) {
          diagnostics.push({ code: "invalid_id", message: `Prop "id" on <${el.tag}> must be a non-empty string`, line: p.line, col: p.col })
        } else if (usedIds.has(p.value.trim())) {
          diagnostics.push({ code: "duplicate_id", message: `Duplicate component id "${p.value.trim()}"`, line: p.line, col: p.col })
        } else {
          explicitId = p.value.trim()
        }
      } else if (p.name === "when") {
        usesV2 = true
        rawComp["@when"] = p.value
      } else if (p.name === "each") {
        usesV2 = true
        rawComp["@each"] = p.value
      } else {
        rawComp[p.name] = p.value
      }
    }

    const id = nextId(el.tag, explicitId)
    rawComp.id = id

    // Lower children: element children -> `children: string[]`, text/expr children -> `text` or `label`
    const childIds: string[] = []
    const textParts: Array<string | { "@path": string }> = []
    for (const ch of el.children) {
      if (ch.kind === "element") {
        const cid = lowerElement(ch)
        if (cid) childIds.push(cid)
      } else if (ch.kind === "text") {
        if (containsHtmlOrScript(ch.value)) {
          diagnostics.push({ code: "html_not_allowed", message: "HTML/script text is not allowed", line: ch.line, col: ch.col })
        } else {
          textParts.push(ch.value)
        }
      } else if (ch.kind === "expr") {
        if (typeof ch.value === "string" || typeof ch.value === "number") {
          textParts.push(String(ch.value))
        } else if (ch.value && typeof ch.value === "object" && "@path" in (ch.value as Record<string, unknown>)) {
          textParts.push(ch.value as { "@path": string })
        } else {
          diagnostics.push({
            code: "invalid_child_expr",
            message: `Child expression inside <${el.tag}> must be text or bind("/path")`,
            line: ch.line,
            col: ch.col,
          })
        }
      }
    }

    if (childIds.length > 0) rawComp.children = childIds
    if (textParts.length > 0) {
      const targetProp = el.tag === "Button" ? "label" : "text"
      if (rawComp[targetProp] === undefined) {
        if (textParts.length === 1) {
          rawComp[targetProp] = textParts[0]
        } else if (textParts.every((t) => typeof t === "string")) {
          rawComp[targetProp] = (textParts as string[]).join(" ")
        } else {
          diagnostics.push({
            code: "mixed_binding_children",
            message: `Cannot mix bind() and literal text inside <${el.tag}>; pass a single binding or static text`,
            line: el.line,
            col: el.col,
          })
        }
      }
    }

    components.push(rawComp as unknown as A2UIComponent)
    return id
  }

  let rootIds: string[] = []
  for (const r of roots) {
    const rid = lowerElement(r)
    if (rid) rootIds.push(rid)
  }
  if (roots.length > 1 && rootIds.length > 1) {
    const wrapId = usedIds.has("root") ? nextId("Column") : nextId("Column", "root")
    components.unshift({ id: wrapId, component: "Column", children: rootIds })
  }

  if (diagnostics.length > 0) return { ok: false, diagnostics }

  // Place root first so flat A2UI renderers start at components[0]
  if (roots.length === 1 && rootIds[0] && components.length > 1) {
    const rootIdx = components.findIndex((c) => c.id === rootIds[0])
    if (rootIdx > 0) {
      const [rootComp] = components.splice(rootIdx, 1)
      components.unshift(rootComp!)
    }
  }

  const catalogId = options.catalogId?.trim() || (usesV2 ? A2UI_COMPANION_CATALOG_2_0 : A2UI_BASIC_CATALOG_ID)
  const validated: A2UIComponent[] = []
  for (const comp of components) {
    const v = validateA2UIComponent(comp, catalogId)
    if (!v.ok) {
      diagnostics.push({ code: v.error, message: `Component "${comp.id}" failed ${catalogId} validation: ${v.error}`, line: 1, col: 1 })
    } else {
      validated.push(v.component)
    }
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics }

  const createMsg: A2UIMessage = {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId,
      catalogId,
      components: validated,
      dataModel,
    },
  }
  const envCheck = validateA2UIMessage(createMsg, catalogId)
  if (!envCheck.ok) {
    return { ok: false, diagnostics: [{ code: envCheck.error, message: `Compiled surface envelope invalid: ${envCheck.error}`, line: 1, col: 1 }] }
  }

  return { ok: true, surfaceId, catalogId, components: validated, dataModel, messages: [envCheck.message] }
}
