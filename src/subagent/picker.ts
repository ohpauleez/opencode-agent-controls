import type { Context, DialogSelectOption } from "@opencode/plugin/tui/context"
import { formatModelRef, type ModelEntry } from "./parse.js"

export const bareSubagent = (text: string): boolean => /^\s*\/subagent\s*$/.test(text)

/** The public OpenTUI editor surface we use; no native OpenTUI dependency is needed in Node. */
interface ComposerEditor {
  readonly plainText: string
  readonly focused: boolean
  readonly isDestroyed: boolean
  readonly traits: { owner?: unknown; role?: unknown }
  readonly extmarks: unknown
  focus(): void
  gotoBufferEnd(): void
  insertText(text: string): void
}

/** Use the same eligibility criteria as the server; permission is checked only on launch. */
export function modelOptions(models: readonly (ModelEntry & { name?: string })[], providers: readonly { id: string; name: string }[]): DialogSelectOption<string>[] {
  const names = new Map(providers.map((provider) => [provider.id, provider.name]))
  return models
    .filter((model) => model.enabled && model.capabilities.tools && model.capabilities.output.includes("text"))
    .map((model) => ({
      title: formatModelRef(model),
      value: formatModelRef(model),
      description: model.name,
      category: names.get(model.providerID) ?? model.providerID,
    }))
    .sort((a, b) => a.category.localeCompare(b.category) || a.value.localeCompare(b.value))
}

/** Match readable names as well as exact references, without adding variants to the list. */
export function searchModels(query: string, options: readonly DialogSelectOption<string>[]): DialogSelectOption<string>[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return options.filter((option) => {
    const text = `${option.title} ${option.description ?? ""} ${option.category ?? ""}`.toLowerCase()
    return terms.every((term) => text.includes(term))
  })
}

/** Only public OpenTUI editor APIs are used; never locate the composer by host IDs or layout. */
function composerEditor(ctx: Context): ComposerEditor | undefined {
  const editor = ctx.renderer.currentFocusedEditor as ComposerEditor | null
  // OpenCode tags its composer through OpenTUI's public editor metadata.
  const traits = editor?.traits
  // InputRenderable extends TextareaRenderable, but is a single-line search/input field.
  if (!editor || !("extmarks" in editor) || "value" in editor || editor.isDestroyed || !editor.focused ||
    traits?.owner !== "opencode" || traits.role !== "prompt" ||
    typeof editor.gotoBufferEnd !== "function" || typeof editor.insertText !== "function") return
  return editor
}

/** Keep the original draft (including its attachments) out of the server until the user finishes it. */
export function setupPicker(ctx: Context): () => void {
  let disposed = false
  let picking = false
  const stop = ctx.ui.slot({
    append: "prompt.footer",
    render(composer) {
      const active = (): boolean => {
        if (disposed || composer.mode !== "normal") return false
        const route = ctx.ui.router.current()
        return route.type === "home" ? composer.sessionID === undefined : route.type === "session" && route.sessionID === composer.sessionID
      }

      async function pick(editor: ComposerEditor): Promise<void> {
        picking = true
        const text = editor.plainText
        const sessionID = composer.sessionID
        const location = { ...(ctx.location ?? ctx.data.location.default()) }
        const valid = (): boolean => {
          if (!active() || composer.sessionID !== sessionID || editor.isDestroyed || editor.plainText !== text) return false
          const current = ctx.location ?? ctx.data.location.default()
          return current.directory === location.directory && current.workspaceID === location.workspaceID
        }
        try {
          let models = ctx.data.location.model.list(location)
          if (models === undefined) {
            await ctx.data.location.model.sync(location)
            models = ctx.data.location.model.list(location)
          }
          if (!valid() || ctx.keymap.mode.current() !== "base") return
          const options = modelOptions(models ?? [], ctx.data.location.provider.list(location) ?? [])
          let selected: string | undefined
          if (options.length === 0) {
            ctx.ui.toast.show({ title: "Subagent", message: "No enabled chat models with tool support are available here. Check /models.", variant: "warning" })
          } else {
            const current = ctx.ui.model.current()
            selected = await ctx.ui.dialog.select({
              title: "Subagent model",
              placeholder: "Search models",
              options,
              current: current ? `${current.providerID}/${current.modelID}` : undefined,
              search: searchModels,
            })
          }
          // A replacement dialog, navigation, or a changed draft must never receive this selection.
          if (!valid() || ctx.keymap.mode.current() !== "base") return
          const focused = ctx.renderer.currentFocusedRenderable
          if (focused && (focused as unknown) !== editor && !focused.isDestroyed) return
          editor.focus()
          editor.gotoBufferEnd()
          editor.insertText(`${/\s$/.test(text) ? "" : " "}${selected ? `${selected} ` : ""}`)
          editor.gotoBufferEnd()
        } catch (error) {
          if (valid()) ctx.ui.toast.show({ title: "Subagent", message: `Could not load the model picker: ${(error as Error).message}`, variant: "error" })
        } finally {
          picking = false
        }
      }

      ctx.keymap.layer(() => ({
        priority: 10,
        enabled: () => {
          const editor = composerEditor(ctx)
          return active() && editor !== undefined && bareSubagent(editor.plainText)
        },
        target: () => ctx.renderer.currentFocusedEditor,
        commands: ["prompt.submit", "input.submit"].map((id) => ({
          // Enter uses input.submit; palette/programmatic submission uses prompt.submit.
          // Reuse both configured bindings, without adding another slash completion.
          id,
          run(_input, event) {
            const editor = composerEditor(ctx)
            if (!active() || !editor || !bareSubagent(editor.plainText)) return false
            event?.preventDefault()
            event?.stopPropagation()
            if (!picking) void pick(editor)
          },
        })),
      }))
      return null
    },
  })
  return () => {
    disposed = true
    stop()
  }
}
