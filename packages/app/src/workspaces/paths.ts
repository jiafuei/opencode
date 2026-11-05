import { comparablePath, containsDirectory, getFilename, sameDirectory } from "@opencode/util/path"
import { displayName } from "@opencode/ui/project-avatar"
import type { WorkspaceDefaultDestination, WorkspaceLastUsed } from "@/settings/model"
import type { SessionInfo, WorktreeDirectory } from "@opencode/client/promise"

type WorkspaceProject = {
  id?: string
  worktree: string
  sandboxes?: readonly string[]
  worktrees?: readonly WorktreeDirectory[]
}

export function workspaceDirectories(project: WorkspaceProject) {
  return [...(project.sandboxes ?? []), ...(project.worktrees ?? []).map((item) => item.directory)].filter(
    (directory, index, items) =>
      !sameDirectory(project.worktree, directory) &&
      items.findIndex((item) => sameDirectory(item, directory)) === index,
  )
}

/** Every non-root directory a new session can run in, from the server inventory and the project's cached lists. */
export function workspaceSelectionDirectories(project: WorkspaceProject, listed: readonly WorktreeDirectory[]) {
  return [
    ...listed.map((item) => item.directory),
    ...(project.worktrees ?? []).map((item) => item.directory),
    ...(project.sandboxes ?? []),
  ]
    .filter((directory) => !sameDirectory(project.worktree, directory))
    .filter((directory, index, items) => items.findIndex((item) => sameDirectory(item, directory)) === index)
}

export function managedWorkspaceDirectories(project: WorkspaceProject) {
  return (project.worktrees ?? [])
    .filter((worktree) => worktree.strategy !== undefined)
    .map((worktree) => worktree.directory)
    .filter((directory) => !sameDirectory(project.worktree, directory))
}

export function workspaceInventory<T extends WorkspaceProject & { id: string }>(projects: readonly T[]) {
  return projects.flatMap((project) =>
    managedWorkspaceDirectories(project).map((directory) => ({ directory, project })),
  )
}

export function filterWorkspaceInventory<T extends { project: { id: string } }>(
  workspaces: readonly T[],
  project: string,
) {
  if (project === "all") return [...workspaces]

  return workspaces.filter((workspace) => workspace.project.id === project)
}

export function sessionsForWorkspace(sessions: readonly SessionInfo[], workspace: string) {
  return sessions
    .filter((session) => session.time.archived === undefined)
    .filter((session) => containsDirectory(workspace, session.location.directory))
    .toSorted((a, b) => b.time.updated - a.time.updated)
}

export function mergeWorkspaceSessionInventory(server: readonly SessionInfo[], cached: readonly SessionInfo[]) {
  const sessions = new Map(server.map((session) => [session.id, session]))
  cached.forEach((session) => {
    const current = sessions.get(session.id)

    if (!current || session.time.updated > current.time.updated) sessions.set(session.id, session)
  })

  return [...sessions.values()]
}

export type WorkspaceDeleteInspection = {
  active: boolean
  linked: boolean
  dirty: boolean
  /** Git couldn't check for changes, because the project's checkout that holds the worktree's repository is gone. */
  unchecked: boolean
}

export function inspectWorkspaceDeletion(input: {
  workspace: string
  activeDirectory?: string
  sessions: readonly SessionInfo[]
  status: "clean" | "dirty" | "unchecked"
}): WorkspaceDeleteInspection {
  return {
    active: !!input.activeDirectory && containsDirectory(input.workspace, input.activeDirectory),
    linked: input.sessions.some(
      (session) =>
        session.time.archived === undefined && containsDirectory(input.workspace, session.location.directory),
    ),
    dirty: input.status === "dirty",
    unchecked: input.status === "unchecked",
  }
}

export function isWorkspaceDirectory(project: WorkspaceProject | undefined, directory: string) {
  if (!project || sameDirectory(project.worktree, directory)) return false

  return workspaceDirectories(project).some((workspace) => containsDirectory(workspace, directory))
}

export function isProjectDirectory(project: WorkspaceProject | undefined, directory: string) {
  if (!project || project.id === "global") return false

  return [project.worktree, ...workspaceDirectories(project)].some((root) => containsDirectory(root, directory))
}

/** `directory` is below the root of the project's main checkout and outside its worktrees, e.g. a monorepo package. */
export function isProjectSubdirectory(project: WorkspaceProject, directory: string) {
  return (
    containsDirectory(project.worktree, directory) &&
    !sameDirectory(project.worktree, directory) &&
    !workspaceDirectories(project).some((workspace) => containsDirectory(workspace, directory))
  )
}

/** The path of `directory` below `root`, e.g. "/packages/app"; empty outside it. */
export function projectSubdirectory(root: string, directory: string) {
  if (!containsDirectory(root, directory) || sameDirectory(root, directory)) return ""

  const normRoot = comparablePath(root)
  const normDir = comparablePath(directory)

  return normRoot.endsWith("/") ? normDir.slice(normRoot.length - 1) : normDir.slice(normRoot.length)
}

export function joinSubdirectory(root: string, subdirectory: string): string {
  if (!subdirectory) return root

  const base = comparablePath(root)
  const suffix = subdirectory.startsWith("/") ? subdirectory : `/${subdirectory}`

  return (base.endsWith("/") ? base.slice(0, -1) : base) + suffix
}

export function canonicalSubdirectory(project: WorkspaceProject, directory: string): string | undefined {
  if (isProjectSubdirectory(project, directory)) return comparablePath(directory)

  const wt = workspaceDirectories(project).find((item) => containsDirectory(item, directory))
  const sub = wt ? projectSubdirectory(wt, directory) : ""

  return sub ? joinSubdirectory(project.worktree, sub) : undefined
}

/**
 * A location below its checkout's root is named after its folder and the project, e.g. "app · opencode". A session
 * passes its `subpath`, which the server knows; a draft has only its path, which matches a worktree nested in the
 * project only once the worktree inventory has loaded.
 */
export function sessionLocationName(
  project: (WorkspaceProject & { name?: string }) | undefined,
  directory: string | undefined,
  subpath?: string,
): string {
  const name = displayName(project ?? { worktree: directory ?? "" })

  if (!project || !directory) return name
  const root = workspaceDirectories(project).find((item) => containsDirectory(item, directory)) ?? project.worktree
  const nested =
    subpath === undefined ? containsDirectory(root, directory) && !sameDirectory(root, directory) : subpath !== ""

  return nested ? `${getFilename(directory)} · ${name}` : name
}

/** Project list entries for a subdirectory are named after its folder and the project, e.g. "app · opencode". */
export function projectEntryName(project: { name?: string; worktree: string; directory?: string }) {
  if (!project.directory) return displayName(project)

  return `${getFilename(project.directory)} · ${displayName(project)}`
}

export function isWorkspaceSelection(project: WorkspaceProject | undefined, selection: string) {
  if (selection === "main" || selection === "create") return true

  if (!project) return false

  if (sameDirectory(project.worktree, selection)) return true

  return isWorkspaceDirectory(project, selection)
}

export function workspaceSelectionDestination(selection: string, projectWorktree: string) {
  return selection === "main" || sameDirectory(selection, projectWorktree) ? "main" : "create"
}

export function workspaceDefaultSelection(
  setting: WorkspaceDefaultDestination,
  lastUsed: WorkspaceLastUsed | undefined,
) {
  if (setting === "local") return "main"

  if (setting === "new") return "create"

  return lastUsed === "workspace" ? "create" : "main"
}
