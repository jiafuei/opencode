import { batch, createEffect, createMemo, createResource, createSignal, onCleanup, Show } from "solid-js"
import type { OpenCodeEvent, SessionInfo } from "@opencode/client"
import path from "path"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { DIALOG_LIST_INSET, dialogWidth, useDialog } from "../ui/dialog"
import { DialogSelect, dialogSelectContentWidth, type DialogSelectRef } from "../ui/dialog-select"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useRoute } from "../context/route"
import { useData } from "../context/data"
import { useClient } from "../context/client"
import { useLocation } from "../context/location"
import { useSessionTabs } from "../context/session-tabs"
import { useTheme } from "../context/theme"
import { Keymap } from "../context/keymap"
import { Locale } from "../util/locale"
import { abbreviateHome } from "../runtime"
import { useTuiPaths } from "../context/runtime"
import { truncateFilePath } from "../ui/file-path"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { stringWidth } from "../util/string-width"
import { parseSessionID } from "@opencode/util/session-mention"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { sessionStatusGutter } from "./dialog-session-list"
import { Spinner } from "./spinner"
import { projectLocationName, projectName, projectSubpath, resolveWorktreeSubdirectory } from "../util/project"
import { useDirectoryRecents } from "../prompt/directory-recents"
import { useStorageOptional } from "../context/storage"

const RECENT_LIMIT = 8
export const DialogOpenKey = Symbol("DialogOpen")

type OpenTarget =
  | { type: "session"; sessionID: string }
  | { type: "project"; directory: string; projectID?: string; subpath?: string }

type OpenView = { type: "projects" } | { type: "worktrees"; projectID: string; subpath?: string }

type OpenSelection = { view: OpenView; filter: string; selected?: OpenTarget }

export function DialogOpen(props: { sessions: SessionInfo[]; onLoad: (sessions: SessionInfo[]) => void }) {
  const dialog = useDialog()
  const route = useRoute()
  const data = useData()
  const client = useClient()
  const location = useLocation()
  const directoryRecents = useStorageOptional() ? useDirectoryRecents() : undefined
  const sessionTabs = useSessionTabs()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const paths = useTuiPaths()
  const dimensions = useTerminalDimensions()
  const shortcuts = Keymap.useShortcuts()
  const [filter, setFilter] = createSignal("")
  const [selectionMoved, setSelectionMoved] = createSignal(false)
  let closed = false
  onCleanup(() => {
    closed = true
  })
  const [recent] = createResource(() => {
    // A late read must not overwrite deletion or placement facts observed in flight.
    const changed = new Map<string, Extract<OpenCodeEvent, { type: "session.deleted" | "session.moved" }>>()
    const unsubscribe = client.event.listen((message) => {
      const event = message.details
      if (event.type === "session.deleted" || event.type === "session.moved") changed.set(event.data.sessionID, event)
    })
    onCleanup(unsubscribe)
    return client.api.session
      .list({ limit: 50, order: "desc", parentID: null, archived: false })
      .then((response) => {
        if (!closed)
          props.onLoad(
            response.data.flatMap((session) => {
              const event = changed.get(session.id)
              if (!event) return [session]
              if (event.type === "session.deleted") return []
              return [moveOpenSession(props.sessions.find((entry) => entry.id === session.id) ?? session, event)]
            }),
          )
        return true
      })
      .catch(() => false)
      .finally(unsubscribe)
  })
  const [projects] = createResource(() =>
    data.project.sync().then(
      () => true,
      () => false,
    ),
  )
  const [view, setView] = createSignal<OpenView>({ type: "projects" })
  const projectID = () => {
    const current = view()
    return current.type === "worktrees" ? current.projectID : undefined
  }
  const worktreeSubpath = () => {
    const current = view()
    return current.type === "worktrees" ? current.subpath : undefined
  }
  const [focus, setFocus] = createSignal<OpenTarget>()
  const [creation, setCreation] = createSignal<OpenSelection>()
  const [creating, setCreating] = createSignal(false)
  let projectsSelection: OpenSelection | undefined
  let select: DialogSelectRef<OpenTarget> | undefined
  let pending: OpenSelection | undefined
  function snapshot(): OpenSelection {
    return { view: view(), filter: select?.filter ?? "", selected: select?.selected?.value }
  }
  function restore(next: OpenSelection) {
    batch(() => {
      setView(next.view)
      setSelectionMoved(false)
      setFocus(next.selected)
      select?.setFilter(next.filter)
    })
    if (next.selected) select?.moveTo(next.selected)
  }
  function back() {
    if (projectsSelection) restore(projectsSelection)
  }
  function newWorktree() {
    if (!projectID()) return
    setCreation(snapshot())
  }
  function cancelCreation() {
    pending = creation()
    setCreation(undefined)
  }
  const [worktrees, worktreeActions] = createResource(projectID, (projectID) =>
    client.api.worktree.list({ projectID }).catch((error: unknown) => {
      toast.show({ title: "Loading worktrees failed", message: errorMessage(error), variant: "error" })
      return []
    }),
  )

  const refreshed = new Set<string>()
  createEffect(() => {
    const id = projectID()
    if (!id || worktrees.latest === undefined || refreshed.has(id)) return
    refreshed.add(id)
    void client.api.worktree.refresh({ projectID: id }).catch(() => undefined)
  })
  onCleanup(
    client.event.on("worktree.updated", (event) => {
      if (event.data.projectID === projectID()) void worktreeActions.refetch()
    }),
  )

  const [matched] = createResource(
    () => parseSessionID(filter()),
    (sessionID) =>
      client.api.session
        .get({ sessionID })
        .then((session) => (session.id === sessionID ? session : undefined))
        .catch(() => undefined),
  )

  const openTabs = createMemo(
    () => new Set(sessionTabs.enabled() ? sessionTabs.tabs().map((tab) => tab.sessionID) : []),
  )
  const currentSessionID = createMemo(() =>
    route.data.type === "session" ? data.session.root(route.data.sessionID) : undefined,
  )
  const attention = (sessionID: string) => sessionTabs.status(sessionID).attention
  const sessions = createMemo(() => {
    const seen = new Set<string>()
    const match = matched()
    const list = [...data.session.list(), ...props.sessions, ...(match ? [match] : [])].filter((session) => {
      if (((session.parentID || data.session.sideParent(session.id)) && session.id !== match?.id) || seen.has(session.id)) return false
      if (session.time.archived !== undefined && session.id !== match?.id) return false
      seen.add(session.id)
      return true
    })
    const attentionByID = new Map(list.map((session) => [session.id, Boolean(attention(session.id))]))
    return list.toSorted((a, b) => {
      const attentionA = attentionByID.get(a.id) ?? false
      const attentionB = attentionByID.get(b.id) ?? false
      if (attentionA !== attentionB) return attentionA ? -1 : 1
      return b.time.updated - a.time.updated
    })
  })

  createEffect(() => {
    const knownRoots = new Set(props.sessions.map((session) => session.id))
    const active = data.session.active()
    active.forEach((id) => {
      void data.session.permission.sync(id).catch(() => undefined)
      void data.session.form.sync(id).catch(() => undefined)
    })
    new Set(
      [
        ...data.session.permission.sessions(),
        ...data.session.form.sessions(),
        ...(recent() === true ? active : []),
      ].map((id) => data.session.root(id)),
    ).forEach((rootID) => {
      if (!knownRoots.has(rootID) && !data.session.get(rootID)) {
        void data.session.sync(rootID).catch(() => undefined)
      }
    })
  })

  const options = createMemo(() => {
    const tabs = openTabs()
    const currentID = currentSessionID()
    // With an empty query the menu shows what is not already one keystroke away: open tabs are
    // visible in the strip, so recents exclude them unless a background session is awaiting input.
    // Typing widens the pool to every session so matching a loaded tab by name still switches to it.
    const candidates = sessions().filter(
      (session) => !tabs.has(session.id) || (attention(session.id) && session.id !== currentID),
    )
    const attentionCount = candidates.filter((session) => attention(session.id)).length
    const recent = filter().trim() ? sessions() : candidates.slice(0, Math.max(RECENT_LIMIT, attentionCount))
    const sessionOptions = recent.map((session) => {
      const project = data.project.get(session.projectID)
      const directory = session.location.directory
      // A worktree session names its checkout after the project, as the session list does.
      const root = session.subpath ? path.resolve(directory, ...session.subpath.split("/").map(() => "..")) : directory
      const label = [
        projectLocationName(project, directory, session.subpath ?? "") ?? path.basename(directory),
        project && project.canonical !== "/" && root !== project.canonical ? path.basename(root) : undefined,
      ]
        .filter(Boolean)
        .join(" / ")
      const state = attention(session.id)
      const running =
        !state &&
        (data.session.status(session.id) === "running" ||
          data.session.family(session.id).some((id) => data.session.status(id) === "running"))
      return {
        title: withTimestampedFallback(session),
        searchText: `${session.id} ${session.location.directory}`,
        value: { type: "session", sessionID: session.id } as OpenTarget,
        category: "Sessions",
        footer: `${label ? `${Locale.truncate(label, 30)} · ` : ""}${timeAgo(session.time.updated)}`,
        onSelect: () => location.set(session.location),
        gutter: sessionStatusGutter(
          theme,
          state,
          running,
          tabs.has(session.id) ? () => <text fg={theme.hue.accent[200]}>▪</text> : undefined,
        ),
      }
    })

    const current = location.ref ?? data.location.default()
    const activeSub = location.current
      ? projectSubpath(location.current.project.directory, location.current.directory)
      : ""
    const activeCanonicalDir = location.current
      ? activeSub
        ? path.join(location.current.project.canonical, activeSub)
        : location.current.project.canonical
      : current.directory
    const sessionList = sessions()
    const projectOptions = data.project
      .list()
      .filter((project) => project.canonical !== "/")
      // Historical project identities can share a checkout. The list is newest-active first.
      .filter((project, index, projects) => projects.findIndex((item) => item.canonical === project.canonical) === index)
      .flatMap((project) => {
        const subdirs = [
          ...(directoryRecents
            ?.list(project.id)
            .map((item) => projectSubpath(project.canonical, item.directory))
            .filter(Boolean) ?? []),
          ...sessionList
            .filter(
              (session) =>
                session.projectID === project.id && session.subpath && ![".", "/"].includes(session.subpath),
            )
            .map((session) => projectSubpath(project.canonical, path.join(project.canonical, session.subpath!)))
            .filter(Boolean),
          ...(location.current?.project.id === project.id
            ? [projectSubpath(location.current.project.directory, location.current.directory)].filter(Boolean)
            : []),
        ]
          .filter((sub, index, list) => list.indexOf(sub) === index)
          .map((subpath) => ({ directory: path.join(project.canonical, subpath), project, subpath }))
          .toSorted((a, b) => a.directory.localeCompare(b.directory))
        return [{ directory: project.canonical, project, subpath: undefined as string | undefined }, ...subdirs]
      })
      .map((item) => {
        const name = projectName(item.project) ?? path.basename(item.project.canonical)
        const title = item.subpath ? `${path.basename(item.subpath)} · ${name}` : name
        const footer = abbreviateHome(item.directory, paths.home)
        const git = item.project.vcs === "git"
        const width =
          dialogSelectContentWidth(Math.min(dialogWidth("large"), dimensions().width - 2)) -
          stringWidth(title) -
          (git ? 2 : 0)
        return {
          title,
          footer: `${truncateFilePath(footer, width)}${git ? " →" : ""}`,
          searchText: `${footer} ${item.subpath ?? ""} ${projectName(item.project) ?? ""}`,
          value: {
            type: "project",
            directory: item.directory,
            ...(git ? { projectID: item.project.id } : {}),
            ...(item.subpath ? { subpath: item.subpath } : {}),
          } as OpenTarget,
          category: "Projects",
          gutter:
            item.directory === activeCanonicalDir
              ? () => <text fg={theme.text.formfield.selected}>●</text>
              : undefined,
        }
      })

    return [...sessionOptions, ...projectOptions]
  })

  const worktreeOptions = createMemo(() => {
    const id = projectID()
    if (!id) return []
    const project = data.project.get(id)
    if (!project) return []
    const current = location.ref ?? data.location.default()
    const sub = worktreeSubpath()
    const items = [
      project.canonical,
      ...(worktrees.loading ? [] : (worktrees() ?? [])).map((worktree) => worktree.directory),
    ]
      .filter((root, index, list) => list.indexOf(root) === index)
      .map((root) => {
        const directory = sub ? path.join(root, sub) : root
        const baseName = projectName(project) ?? path.basename(root)
        const title =
          root === project.canonical ? (sub ? `${path.basename(sub)} · ${baseName}` : baseName) : path.basename(root)
        return { root, directory, title }
      })
      .toSorted((a, b) => {
        if (a.root === project.canonical) return -1
        if (b.root === project.canonical) return 1
        if (a.directory === current.directory) return -1
        if (b.directory === current.directory) return 1
        return 0
      })
    const width = Math.max(
      0,
      dialogSelectContentWidth(Math.min(dialogWidth("large"), dimensions().width - 2)) -
        Math.max(...items.map((item) => stringWidth(item.title))),
    )
    return items.map((item) => {
      const footer = truncateFilePath(abbreviateHome(item.directory, paths.home), width)
      return {
        title: item.title,
        footer: footer + " ".repeat(Math.max(0, width - stringWidth(footer))),
        value: {
          type: "project",
          directory: item.directory,
          projectID: id,
          ...(sub ? { subpath: sub } : {}),
        } as OpenTarget,
        gutter:
          item.directory === current.directory ? () => <text fg={theme.text.formfield.selected}>●</text> : undefined,
      }
    })
  })

  return (
    <box>
      <Show
        when={creation()}
        fallback={
          <DialogSelect
            ref={(value) => {
              select = value
              dialog.setSize("large")
              if (!pending) return
              const previous = pending
              pending = undefined
              restore(previous)
            }}
            title={
              projectID()
                ? `${worktreeSubpath() ? `${path.basename(worktreeSubpath()!)} · ` : ""}${projectName(data.project.get(projectID()!)) ?? "Project"} / Worktrees`
                : "Open"
            }
            placeholder={projectID() ? "Search worktrees…" : "Search sessions and projects…"}
            options={projectID() ? worktreeOptions() : options()}
            current={
              currentSessionID() ? ({ type: "session", sessionID: currentSessionID()! } as OpenTarget) : undefined
            }
            focusTarget={focus()}
            focusCurrent={focus() !== undefined}
            sectionNavigation={true}
            preserveSelection={selectionMoved()}
            onMove={() => {
              setSelectionMoved(true)
            }}
            onCancel={view().type === "projects" ? undefined : back}
            onFilter={setFilter}
            emptyView={
              <Show when={!recent.loading && !projects.loading}>
                <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
                  <text fg={theme.text.muted}>No recent sessions or projects</text>
                </box>
              </Show>
            }
            footer={
              <Show
                when={
                  projectID()
                    ? worktrees.loading
                    : recent.loading || projects.loading || recent() === false || projects() === false
                }
              >
                <box>
                  <Show when={projectID() && worktrees.loading}>
                    <Spinner color={theme.text.muted}>Loading worktrees…</Spinner>
                  </Show>
                  <Show when={!projectID() && (recent.loading || projects.loading)}>
                    <Spinner color={theme.text.muted}>Refreshing sessions and projects…</Spinner>
                  </Show>
                  <Show when={!projectID() && (recent() === false || projects() === false)}>
                    <text fg={theme.text.feedback.error.base}>
                      Could not refresh{" "}
                      {recent() === false ? (projects() === false ? "sessions and projects" : "sessions") : "projects"}.
                    </text>
                  </Show>
                </box>
              </Show>
            }
            bindings={[
              ...(!projectID()
                ? [
                    {
                      bind: "right",
                      title: "Show project worktrees",
                      group: "Dialog",
                      run: () => {
                        const target = select?.selected?.value
                        if (target?.type !== "project" || !target.projectID) return
                        projectsSelection = snapshot()
                        restore({
                          view: { type: "worktrees", projectID: target.projectID, subpath: target.subpath },
                          filter: "",
                          selected: {
                            type: "project",
                            directory: target.directory,
                            projectID: target.projectID,
                            ...(target.subpath ? { subpath: target.subpath } : {}),
                          },
                        })
                      },
                    },
                  ]
                : []),
              ...(projectID()
                ? [
                    {
                      bind: "left",
                      title: "Return to projects",
                      group: "Dialog",
                      run: back,
                    },
                    { bind: "ctrl+n", title: "New worktree", group: "Dialog", run: newWorktree },
                  ]
                : []),
            ]}
            footerHints={[...(projectID() ? [{ title: "new worktree", label: "ctrl+n" }] : [])]}
            noMatchView={
              <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
                <text fg={theme.text.muted}>
                  {projectID()
                    ? worktrees.loading
                      ? "Loading worktrees…"
                      : "No matching worktrees"
                    : recent.loading || projects.loading || matched.loading
                      ? "Searching sessions and projects…"
                      : shortcuts.get("session.list")
                        ? `No matches · search all sessions with ${shortcuts.get("session.list")}`
                        : "No matches"}
                </text>
              </box>
            }
            onSelect={async (option) => {
              dialog.clear()
              if (option.value.type === "session") {
                route.navigate({ type: "session", sessionID: option.value.sessionID })
                return
              }
              const subpath = option.value.subpath
              if (subpath && option.value.projectID) {
                const project = data.project.get(option.value.projectID)
                if (project) {
                  directoryRecents?.touch(option.value.projectID, path.join(project.canonical, subpath))
                }
              }
              // A worktree on another branch may not have the subdirectory; open its root instead.
              const target = {
                directory: subpath
                  ? await resolveWorktreeSubdirectory(
                      client.api,
                      path.resolve(option.value.directory, ...subpath.split("/").map(() => "..")),
                      subpath,
                    )
                  : option.value.directory,
              }
              route.navigate({ type: "home", location: target })
              location.set(target)
            }}
          />
        }
      >
        <DialogPrompt
          size="large"
          title={`${worktreeSubpath() ? `${path.basename(worktreeSubpath()!)} · ` : ""}${projectName(data.project.get(projectID()!)) ?? "Project"} / New worktree`}
          placeholder="Worktree name (optional)"
          description={() => <text fg={theme.text.muted}>Leave blank for a random name.</text>}
          busy={creating()}
          busyText="Creating worktree…"
          onCancel={cancelCreation}
          onConfirm={(value) => {
            const id = projectID()!
            const previous = creation()
            const sub = previous?.view.type === "worktrees" ? previous.view.subpath : undefined
            setCreating(true)
            void client.api.worktree
              .create({
                projectID: id,
                ...(value.trim() ? { name: value.trim() } : {}),
              })
              .then((created) => resolveWorktreeSubdirectory(client.api, created.directory, sub))
              .then((directory) => {
                if (closed || creation() !== previous) return
                const target = {
                  directory,
                }
                dialog.clear()
                route.navigate({ type: "home", location: target })
                location.set(target)
              })
              .catch((error: unknown) =>
                toast.show({ title: "Creating worktree failed", message: errorMessage(error), variant: "error" }),
              )
              .finally(() => setCreating(false))
          }}
        />
      </Show>
    </box>
  )
}

export function moveOpenSession(session: SessionInfo, event: Extract<OpenCodeEvent, { type: "session.moved" }>) {
  return {
    ...session,
    location: event.data.location,
    projectID: event.data.projectID ?? session.projectID,
    subpath: event.data.subpath,
    time: { ...session.time, updated: Math.max(session.time.updated, event.created) },
  }
}

function timeAgo(timestamp: number) {
  const minutes = Math.floor((Date.now() - timestamp) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  return `${Math.floor(days / 365)}y`
}
