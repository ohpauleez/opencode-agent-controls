# opencode-agent-controls

An OpenCode V2 plugin with two controls:

- **Skill visibility:** choose, per project, which skills are advertised to the
  model, without uninstalling them (`/skill-toggle`).
- **Subagents on other models:** start a subagent on a model you name
  (`/subagent`), and decide which models subagents may use with ordinary
  permission rules (`subagent_model`).

Requires OpenCode V2.4.4 or newer and Node.js 22+.

## Install

From a checkout:

```sh
npm ci
npm run build
```

Add the checkout's absolute path to `plugins` in a project's `opencode.jsonc`, or
in `~/.config/opencode/opencode.jsonc` to load it in every project:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-agent-controls"],
}
```

Every option is optional ([example](examples/opencode.jsonc)):

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-agent-controls",
      "options": {
        "skills": { "default": "hidden" },
        "subagent": { "agent": "general", "depth": 1 },
      },
    },
  ],
}
```

The package name `opencode-agent-controls` is prepared for publishing to npm, but
is not published yet. After `npm pack`, install the tarball in an npm project
and reference its installed directory.

## Skill visibility

The plugin works on every skill OpenCode registers: built-in skills, skill
directories (`.opencode/skills`, `.agents/skills`, `.claude/skills`,
`~/.config/opencode/skills`), `skills` config entries, MCP skills and skills
added by other plugins.

Each skill falls into one of three tiers:

- **Enabled (`enabled`):** advertised to the model in `<available_skills>` (when
  it has a description and the agent's permissions allow it), even if its own
  frontmatter sets `opencode/autoinvoke: false`.
- **Listable (`listable`):** hidden from `<available_skills>`, but discoverable
  on demand through the `list_additional_skills` direct tool (with an optional
  `query` filter). Explicit `listable` overrides a skill's own
  `opencode/autoinvoke: false`, while `default listable` only makes
  natively-visible, described skills listable.
- **Disabled (`disabled`):** hidden from `<available_skills>` and excluded from
  `list_additional_skills`.

A hidden skill stays registered. The model doesn't see it in `<available_skills>`,
but you can still load it by exact ID when permitted: mention `@skill-id` in a
prompt, or ask the agent to load that ID with the `skill` tool.

When at least one registry-level listable candidate exists in the location, the
plugin exposes the direct tool `list_additional_skills({ query? })`. When none
exist, the tool is omitted so projects not using `listable` pay no extra tool
tokens. Calling `list_additional_skills` filters out skills denied by the
calling agent's or session's `skill` permissions (without revealing denied IDs,
descriptions, or counts); skills with `ask` permissions remain discoverable
without prompting until the agent actually loads one.

```text
/skill-toggle list
/skill-toggle disable workspace
/skill-toggle enable find-literature semantic-scholar
/skill-toggle listable literature-report
/skill-toggle unset workspace
/skill-toggle default listable
/skill-toggle default hidden
/skill-toggle reset
/skill-toggle help
```

| Command | Effect |
|---|---|
| `list` (or no command) | Every installed skill, its registry status (`advertised`, `listable`, or `hidden`), and why |
| `enable ID...` | Advertise skills, even ones whose own frontmatter hides them |
| `listable ID...` | Hide skills from `<available_skills>`, but make them discoverable via `list_additional_skills` |
| `disable ID...` | Hide skills and exclude them from discovery; they stay callable by exact ID when permitted |
| `unset ID...` | Remove skills' overrides so the default applies |
| `default native` | Every skill without an override keeps its own setting; nothing is listable unless explicitly in `listable` |
| `default listable` | Hide non-overridden skills from `<available_skills>`, and make natively-visible, described ones listable |
| `default hidden` | Hide non-overridden skills from both `<available_skills>` and `list_additional_skills` |
| `reset` | Remove the default and every override |

`enable`, `listable`, and `disable` reject IDs that aren't installed. Replies
appear in a dialog without starting a model turn; close it with Escape. Changes
apply to the next model step, including in ongoing conversations.

### The project file

Skill settings are stored under `skills` in `.opencode/agent-controls.json`, in
the directory OpenCode runs in (its location). Sessions in that location share
it. Other directories and worktrees have their own settings, so start OpenCode
from the project root.

```json
{
  "skills": {
    "default": "listable",
    "enabled": ["find-literature", "semantic-scholar"],
    "listable": [],
    "disabled": ["workspace"]
  }
}
```

- Every field is optional. Without a file, or with `default` left out, every
  skill keeps its own setting, so installing the plugin changes nothing.
- Precedence for overlapping entries: `disabled` beats `enabled`, which beats
  `listable`, which beats `default`. The file's `default` beats the
  `skills.default` plugin option.
- IDs are exact and case-sensitive, including MCP skills such as `team:deploy`.
  IDs of skills that are no longer installed are kept, and `list` shows them as
  `missing` (deduplicated across arrays).
- Commands write the file atomically. Edits made outside OpenCode apply at the
  next admitted user prompt, `/skill-toggle` command, or `list_additional_skills`
  call. If the file is invalid, the previous settings stay in effect, each
  session's next prompt reports the problem, and commands refuse to change the
  file until it is fixed.
- `/skill-toggle` and the terminal command below apply each change to the file as
  it is at that moment, under a lock (`agent-controls.json.lock`), so changes made
  at the same time by OpenCode and the terminal are all kept. Editing the file by
  hand doesn't take the lock. A lock left behind by a process that exited is
  removed automatically, as is any lock older than 30 seconds.

From a terminal, the same commands change the file. An installed package
provides `agent-controls`; from a checkout, run `node dist/cli.js`:

```sh
agent-controls --project /absolute/path/to/project skills default hidden
```

The terminal can't see which skills are installed, so it doesn't check IDs, and
`list` shows the file rather than each skill's state.

## Subagents on other models

In the TUI, submit `/subagent` without arguments to open a searchable model
picker. Choose a model with Enter or a click; the composer is filled with
`/subagent provider/model `, focused at the end, so you can continue typing an
optional `@agent` and your prompt. Escape cancels the picker and leaves
`/subagent ` ready for manual model entry. If slash autocomplete is open, Enter
first completes the command; submit it again to open the picker. Your configured
submit key works too.

The picker lists enabled chat models with tool support, grouped by provider.
It picks a model only: to use a variant, append `#variant` to the model reference
before its trailing space. Picking a model does not launch anything, request
permission, or change the parent's model. Finish the prompt and submit it to
launch the subagent, with the usual checks below. Attachments stay in the draft.
If no suitable models are available, a notice is shown and the command stays in
the composer. Nothing is remembered between picker invocations.

Commands with arguments work as before, and `/subagent help` shows usage.
The picker is TUI-only; a bare command through the HTTP API still shows usage
through the status event.

```text
/subagent openai/gpt-6.1-sol#high Review the auth flow for token leaks
/subagent anthropic/claude-haiku-5-5 @explore Map where request timeouts are configured
```

`/subagent provider/model[#variant] [@agent] <prompt>` starts a subagent on that
model as a child of the current session:

- **Model:** required, and always first. Use the IDs from `/models`; a variant
  follows `#`.
- **Agent:** an `@agent` right after the model, picked from the composer's
  suggestions or typed. Without one, the `subagent.agent` option applies, which
  is `general` unless configured.
- **Prompt:** everything after that. Files and skills attached in the composer
  are passed to the subagent.

Before starting anything, the command checks that:

1. a subagent may start here: the `subagent.depth` option (default `1`) allows
   that many generations below a top-level session, so by default a subagent
   can't start subagents, and `0` turns `/subagent` off. OpenCode's own limit is
   `experimental.subagent_depth`, which plugins can't read, so if you change it,
   set `subagent.depth` to the same value;
2. the agent can run as a subagent (any agent not limited to primary use, hidden
   or not), as for OpenCode's own subagent tool;
3. the model is available here, enabled, a chat model with tool support, and
   has the variant you named;
4. the current agent may launch that agent (the `subagent` permission, the same
   check OpenCode's subagent tool makes), and the model is allowed (the
   `subagent_model` permission, below). An `ask` rule prompts you.

It then creates the child session, named after the agent, model and prompt,
and sends it the prompt. If OpenCode refuses the prompt (for example, an
attachment can't be read), the child is removed and the error shown. The reply
dialog names the child session, which you can open from the session list to
follow or continue it.

When the subagent finishes, OpenCode reports its final reply to the parent
session and wakes it, as for any subagent. Once the child has its prompt, the
plugin also leaves the parent a note saying who started the subagent, on which
model, and with what prompt. If the parent is idle, the note waits and arrives
together with the result, so the parent's model runs once per result. If the
parent is busy, it reads the note at its next step, which can add a step to the
run in progress.

Without this plugin you can ask the agent for the same thing, for example "use
the general subagent with `openai/gpt-6.1-sol#high` to review the auth flow".
OpenCode's subagent tool accepts a model, but whether it is used depends on the
model's reading of your request. `/subagent` starts the subagent directly.

### Model policy

The plugin adds the permission action `subagent_model`. Its resource is the model
as `provider/model`, plus `#variant` when one is given, the same form as
`generate_image`. Every agent's base policy allows all actions, so nothing
changes until you add rules:

```jsonc
{
  "permissions": [
    { "action": "subagent_model", "resource": "anthropic/claude-opus-*", "effect": "ask" },
    { "action": "subagent_model", "resource": "openrouter/*", "effect": "deny" },
  ],
}
```

The rules apply to every subagent, however it starts:

- **`/subagent`** checks the model before anything starts, and an `ask` prompts
  you in the current session.
- **The model's calls to OpenCode's `subagent` tool with an explicit `model`** are
  checked on that tool call, so an `ask` belongs to it and a denial is the tool's
  result, which the model sees. Calls that OpenCode's tool will reject anyway
  (an unknown agent, an unavailable model, the depth limit) are left to it, so
  they never prompt.
- **Every other child session** is checked when its model first serves a
  request. This covers Code Mode's `agent()` and `agent.start()`, subagent calls
  without a model (which use the agent's configured model or the parent's),
  continued subagents switched to another model, and agents' configured models.
  A denied child fails before reaching the model, and its parent gets a failed
  result ("Permission denied: subagent_model"); a Code Mode script gets that
  error. An `ask` appears as a permission request of the child session.

Each child is checked once per model, and a launch already allowed in the parent
isn't asked again in its child. A model chosen without a variant is checked
without one: OpenCode records it as variant `default`, which the check ignores.
**Allow always** saves the exact model reference. Rules under
`agents.<id>.permissions` apply to that agent's launches, and
[policies](https://opencode.ai/docs/policies/) can deny models outright.

Not covered: models used by top-level sessions, and Code Mode's `llm()`, which
makes single model calls in the script's own session rather than starting
subagents. The check on child sessions relies on OpenCode's experimental
`experimental.model.resolve` plugin hook (OpenCode 2.4.4).

## Behavior and limits

- **Visibility is not permission.** Skill visibility only sets each skill's
  `autoinvoke` flag and determines registry-level discovery candidates. Native
  suppression (`opencode/autoinvoke: false`) can be explicitly overridden by
  `enable` or `listable`, but OpenCode `skill` permissions and managed policies
  cannot. `/skill-toggle list` reports registry-level statuses (`advertised`,
  `listable`, `hidden`), not per-agent permission results. When the model calls
  `list_additional_skills`, candidates denied by the calling agent's or
  session's `skill` rules are omitted (without exposing denied IDs,
  descriptions, or counts); `ask` rules remain discoverable without prompting,
  and OpenCode still enforces all `skill` permissions, `tool.use` policies, and
  MCP digest-specific rules when a skill is loaded. Use `disable` rather than a
  deny rule for skills you still want to load by hand.
- **Location-wide tool exposure.** `list_additional_skills` is registered for
  the location whenever at least one registry-level listable candidate exists,
  independent of any single session's permissions. If a particular agent or
  session has permissions that deny every candidate, the tool remains
  registered for the location and returns a generic empty message for that
  caller.
- **Refresh boundaries.** External edits to `.opencode/agent-controls.json`
  apply at the next admitted user prompt, `/skill-toggle` command, or
  `list_additional_skills` call — not before every model step or
  background-result wake-up.
- **Disabling doesn't erase context.** Instructions from a skill that was already
  loaded stay in the conversation, and earlier messages may still describe a
  skill that is now hidden. Start a new session for a clean context.
- **Ordering.** OpenCode replays skill transforms in registration order, and it
  registers skill directories, config sources and MCP skills after user plugins
  load. When the plugin observes an external rebuild or a skill added or changed
  after its transform, it moves its transform last so it captures the true
  pre-selection native state. It checks at startup, before each admitted prompt,
  on commands and discovery-tool calls, and when OpenCode reports a skill
  update. A plugin that edits skills after this one, and also moves itself last,
  would conflict with it.
- **Subagent results cost a parent turn.** Each finished subagent wakes its
  parent once, which runs the parent's model.
- **Replies are TUI dialogs.** Command replies and errors are sent as the RPC
  event `rpc.agent-controls.status` on `/api/event`, which the TUI shows. A
  command called through the HTTP API returns no reply text, though a failed
  command still fails. Desktop and web don't show these replies yet; other
  clients can subscribe to the event.
- **Restarts.** Subagents started by `/subagent` aren't registered with the job
  OpenCode uses to recover subagents after a restart. If the server restarts
  while one runs, its result may not reach the parent. This has not been tested.

## Example: Asta research skills

[asta-plugins](https://github.com/allenai/asta-plugins) installs about 30 research
skills. To advertise only the ones a project needs while keeping the rest
discoverable on demand via `list_additional_skills`:

```sh
npx skills add allenai/asta-plugins -g -a opencode
```

```text
/skill-toggle default listable
/skill-toggle enable find-literature semantic-scholar
```

Or use `/skill-toggle default hidden` to exclude the other skills from
`list_additional_skills` as well. Hidden skills stay callable by exact ID when
permitted, for example `@literature-report`. A literature search can then run on
another model:

```text
/subagent anthropic/claude-haiku-5-5 Use find-literature to collect recent papers on protein folding
```

## Develop and test

```sh
npm test
```

The tests cover:

- skill selection parsing and precedence, the plugin against a simulated skill
  registry (including skills registered after it), per-session problem reports,
  and the file lock, including terminal and plugin writers changing the file at
  the same time;
- `/subagent` parsing, attachments, validation, the depth limit, permission
  order, failed launches, and the model policy at each point it applies, against
  a simulated context;
- TUI feedback filtering, and the packed npm tarball with its CLI;
- the TUI model picker's matching, model filtering and search, cancellation,
  draft safety, and cleanup against a simulated context.

A native smoke test then starts an isolated OpenCode server (the pinned
`@opencode/cli` development dependency, or `OPENCODE_BIN`), with Code Mode
agents turned on. Its models answer from a scripted OpenAI-compatible server
inside the test, so no credentials or real model calls are needed. It checks
skills from a project directory, `~/.agents/skills`, frontmatter and another
plugin. For subagents it checks:

- the `/subagent` child's model and variant, and the single parent turn for the
  note and the result;
- the depth limit;
- `subagent_model` denials for the command and for a scripted subagent tool
  call;
- that an `ask` rule asks once per launch;
- that denied models are stopped for an agent's configured model and for Code
  Mode's `agent()`.

A separate native TUI test runs the pinned CLI in an isolated POSIX
pseudo-terminal. It checks Enter and remapped submit keys, slash autocomplete,
Escape, keyboard and mouse model selection, focus and cursor restoration, and
launching a completed prompt with a file attached. It uses the same scripted
model server, with no credentials or real model calls. This test requires
Python 3 and a POSIX platform and is skipped when they are unavailable.

Fixture skills are written at test time, so the repository contains no
`SKILL.md` files.
