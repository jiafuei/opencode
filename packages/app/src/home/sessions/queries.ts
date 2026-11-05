import type { SessionInfo, SessionListInput } from "@opencode/client/promise"
import { hashKey, queryOptions, skipToken } from "@tanstack/solid-query"
import type { ServerConnection } from "@/runtime/server/registry"
import type { ServerCtx } from "@/runtime/server/runtime"
import type { LocalProject } from "@/shell/state/layout"
import { joinSubdirectory, projectSubdirectory, workspaceSelectionDirectories } from "@/workspaces/paths"
import { isSessionNotFoundError } from "@/runtime/server/errors"
import { looksLikeSessionID } from "@/session/search"
import { HOME_SESSION_INDEX_LIMIT, loadHomeSessionIndex } from "./index"
import { HOME_SESSIONS_FETCH_TIMEOUT_MS } from "./load-machine"

export const HOME_SESSION_SEARCH_LIMIT = 50

type SessionList = (
  input: SessionListInput,
  options: { signal?: AbortSignal },
) => Promise<{ data: SessionInfo[] }>

// Keep the immutable result opaque so Solid Query does not recursively unwrap every session on mount.
const selectSessions = (sessions: SessionInfo[]) => () => sessions

/**
 * The server's title matches for Home's search: in each of the selected project's directories, or the whole server.
 * Archived matches are their own page, so recently archived sessions cannot crowd active ones out of the limit, and a
 * failed page drops only its own matches.
 */
export async function searchHomeSessions(
  list: SessionList,
  input: { search: string; directories: readonly string[] | undefined; archived: boolean },
  signal?: AbortSignal,
) {
  const scopes = input.directories?.map((directory) => ({ directory })) ?? [{}]
  const pages = input.archived ? [false, true] : [false]

  const results = await Promise.allSettled(
    scopes.flatMap((scope) =>
      pages.map((archived) =>
        list(
          { ...scope, parentID: null, search: input.search, archived, limit: HOME_SESSION_SEARCH_LIMIT },
          { signal },
        ),
      ),
    ),
  )

  const failure = results.find((result) => result.status === "rejected")

  if (failure && results.every((result) => result.status === "rejected")) throw failure.reason

  return results.flatMap((result) => (result.status === "fulfilled" ? result.value.data : []))
}

export function homeSessionSearchQuery(
  conn: ServerConnection.Any | undefined,
  ctx: ServerCtx | undefined,
  input: { search: string; directories: string[] | undefined; archived: boolean },
) {
  return queryOptions({
    queryKey: ["home-session-search", conn, input.search, input.directories, input.archived] as const,
    queryFn:
      ctx && input.search
        ? ({ signal }) =>
            searchHomeSessions(
              (request, options) => ctx.sdk.api.session.list(request, options),
              input,
              withDeadline(signal),
            )
        : skipToken,
    retry: false,
    gcTime: 30_000,
    // New text keeps the previous matches on the same server and scope until its own arrive; the caller filters them
    // by the current text. Another server or scope starts empty.
    placeholderData: (previous, query) => {
      if (!query || query.queryKey[1] !== conn) return

      return hashKey(query.queryKey.slice(3)) === hashKey([input.directories, input.archived]) ? previous : undefined
    },
    select: selectSessions,
  })
}

export function homeSessionsQuery(conn: ServerConnection.Any | undefined, ctx: ServerCtx | undefined) {
  return queryOptions({
    queryKey: ["home-sessions", conn] as const,
    queryFn: ctx
      ? ({ signal }) => loadHomeSessionIndex((input, options) => ctx.sdk.api.session.list(input, options), signal)
      : skipToken,
    retry: false,
    staleTime: 30_000,
    // Returning to Home shows the last list and refreshes it, instead of loading again once the cache expires.
    gcTime: Infinity,
    refetchOnMount: true,
    refetchOnReconnect: true,
    select: selectSessions,
  })
}

// A subdirectory entry lists the sessions of that subdirectory, in the main checkout and in each worktree.
export function projectSessionDirectories(project: LocalProject) {
  const roots = [project.worktree, ...workspaceSelectionDirectories(project, [])]

  if (!project.directory) return roots
  const subdirectory = projectSubdirectory(project.worktree, project.directory)

  return roots.map((root) => joinSubdirectory(root, subdirectory))
}

// A project entry matches sessions by project and subpath, which covers every worktree. The global project and
// directories without one match by exact directory.
export type ProjectSessionScope = {
  readonly project?: { readonly id: string; readonly subpath: string }
  readonly directories: string[]
}

export function projectSessionScope(project: LocalProject): ProjectSessionScope {
  const directories = projectSessionDirectories(project)

  if (!project.id || project.id === "global") return { directories }

  return {
    project: {
      id: project.id,
      subpath: project.directory ? projectSubdirectory(project.worktree, project.directory).slice(1) : "",
    },
    directories,
  }
}

export async function lookupHomeSession(ctx: ServerCtx, sessionID: string, signal?: AbortSignal) {
  const session = await ctx.sdk.api.session.get({ sessionID }, { signal }).catch((cause: unknown) => {
    if (!isSessionNotFoundError(cause, sessionID)) throw cause
  })

  return session && !session.time.archived ? session : undefined
}

/** Quiet projects can be missing entirely from the bounded server-wide index. Search each checkout directly. */
export function projectSessionsQuery(
  conn: ServerConnection.Any | undefined,
  ctx: ServerCtx | undefined,
  scope: ProjectSessionScope | undefined,
  search = "",
) {
  return queryOptions({
    queryKey: ["project-sessions", conn, scope, search] as const,
    retry: false,
    gcTime: 30_000,
    queryFn:
      ctx && scope
        ? async ({ signal }) => {
            const deadline = withDeadline(signal)

            if (looksLikeSessionID(search)) {
              const exact = await lookupHomeSession(ctx, search, deadline)

              return { sessions: exact ? [exact] : [], partial: false }
            }

            if (scope.project) {
              const result = await ctx.sdk.api.session.list(
                {
                  project: scope.project.id,
                  subpath: scope.project.subpath,
                  parentID: null,
                  limit: HOME_SESSION_INDEX_LIMIT,
                  order: "desc",
                  search: search || undefined,
                },
                { signal: deadline },
              )

              return { sessions: result.data, partial: false }
            }

            const results = await Promise.allSettled(
              scope.directories.map((directory) =>
                ctx.sdk.api.session.list(
                  {
                    directory,
                    parentID: null,
                    limit: HOME_SESSION_INDEX_LIMIT,
                    order: "desc",
                    search: search || undefined,
                  },
                  { signal: deadline },
                ),
              ),
            )

            const sessions = results.flatMap((result) => (result.status === "fulfilled" ? result.value.data : []))

            const failure = results.find((result) => result.status === "rejected")

            if (failure && results.every((result) => result.status === "rejected")) throw failure.reason

            return { sessions, partial: !!failure }
          }
        : skipToken,
    select: (result) => () => result,
  })
}

// A stalled server ends the request instead of leaving search loading. Older WebKit supports cancelling the query but
// has no AbortSignal.any.
function withDeadline(signal: AbortSignal) {
  return "any" in AbortSignal && "timeout" in AbortSignal
    ? AbortSignal.any([signal, AbortSignal.timeout(HOME_SESSIONS_FETCH_TIMEOUT_MS)])
    : signal
}
