#!/usr/bin/env node
import { resolve } from "node:path"
import { changeSelection, describeFile, readSelection, selectionPath, updateSelection, usage } from "./skills/selection.js"

export const help = `Usage: agent-controls [--project DIRECTORY] skills <command> [ID...]

Skill visibility ${usage.charAt(0).toLowerCase()}${usage.slice(1)}

Settings are stored in DIRECTORY/.opencode/agent-controls.json (default: the
current directory). The terminal cannot see which skills are installed, so it
does not check IDs; in OpenCode, /skill-toggle takes the same commands and does.
/subagent needs a running OpenCode session and has no terminal equivalent.`

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  let project = process.cwd()
  const index = args.indexOf("--project")
  if (index !== -1) {
    if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("--project requires a directory")
    project = resolve(args[index + 1])
    args.splice(index, 2)
  }
  const [area, action, ...rest] = args
  if (!area || area === "--help" || area === "help" || (area === "skills" && (!action || action === "help" || action === "--help"))) {
    console.log(help)
    return
  }
  if (area !== "skills") throw new Error(`Unknown area: ${area}. Use: agent-controls skills <command>`)
  const path = selectionPath(project)
  let selection
  if (action === "list") {
    if (rest.length) throw new Error("list takes no arguments")
    selection = await readSelection(path)
  } else {
    selection = await updateSelection(path, (current) => changeSelection(current, action, rest))
  }
  console.log(describeFile(selection, path))
  if (action !== "list") console.log("OpenCode applies file changes at the next prompt, /skill-toggle command, or list_additional_skills call.")
}

main().catch((error) => {
  console.error((error as Error).message)
  process.exitCode = 1
})
