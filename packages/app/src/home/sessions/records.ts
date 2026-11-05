import type { SessionInfo } from "@opencode/client/promise"
import type { LocalProject } from "@/shell/state/layout"
import { compareSessionTime } from "@/shell/layout/helpers"
import { pathKey } from "@/workspaces/path-key"
import { sessionLocationName } from "@/workspaces/paths"
import { getFilename } from "@opencode/util/path"
import type { ProjectSessionScope } from "./queries"

export type HomeSessionRecord = {
  session: SessionInfo
  project: LocalProject
  projectName: string
}

export function homeSessionLocation(directory: string, branch?: string) {
  return { worktree: getFilename(directory) || directory, branch }
}

export function buildHomeSessionRecords(input: {
  sessions: () => SessionInfo[]
  projectScope: () => ProjectSessionScope | undefined
  projects: () => LocalProject[]
  resolveProject?: (session: SessionInfo) => LocalProject | undefined
}) {
  const scope = input.projectScope()
  const scoped = scope?.project
  const directories = scope ? new Set(scope.directories.map(pathKey)) : undefined

  const sessions = scoped
    ? input
        .sessions()
        .filter((session) => session.projectID === scoped.id && (session.subpath ?? "") === scoped.subpath)
    : directories
        ? input.sessions().filter((session) => directories.has(pathKey(session.location.directory)))
        : input.sessions()

  return [...new Map(sessions.map((session) => [session.id, session] as const)).values()]
    .sort(compareSessionTime)
    .map((session) => {
      const project = input.resolveProject?.(session) ??
        homeProjectForSession(session, input.projects()) ?? {
          id: session.projectID,
          worktree: session.location.directory,
        }

      return { session, project, projectName: sessionLocationName(project, session.location.directory, session.subpath ?? "") }
    })
}

// Worktree inventories load on demand, so a worktree session may not match any directory yet;
// the session's project ID still identifies its added project.
export function homeProjectForSession<T extends { id?: string; worktree: string; sandboxes?: readonly string[] }>(
  session: SessionInfo,
  projects: readonly T[],
) {
  const directory = pathKey(session.location.directory)

  return (
    projects.find(
      (item) =>
        pathKey(item.worktree) === directory || item.sandboxes?.some((sandbox) => pathKey(sandbox) === directory),
    ) ?? (session.projectID === "global" ? undefined : projects.find((item) => item.id === session.projectID))
  )
}
