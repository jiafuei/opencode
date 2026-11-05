import path from "path"

export function projectName(project?: { canonical: string; name?: string }, fallback = "") {
  const canonical = project?.canonical ?? fallback
  if (canonical === "/") return fallback ? path.basename(fallback) : undefined
  return project?.name || path.basename(canonical)
}

export function projectSubpath(root?: string, directory?: string): string {
  if (!root || !directory) return ""
  const relative = path.relative(root, directory).replaceAll("\\", "/")
  return relative && relative !== "." && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : ""
}

export function projectLocationName(
  project?: { canonical: string; name?: string },
  directory?: string,
  subpath?: string,
): string | undefined {
  const base = projectName(project, directory)
  // The global project already falls back to the directory's own name.
  if (project?.canonical === "/") return base
  // A session passes its own subpath: matching its path against the main checkout would also catch a worktree
  // nested inside it.
  const sub =
    subpath === undefined
      ? projectSubpath(project?.canonical, directory)
      : [".", "/"].includes(subpath)
        ? ""
        : subpath
  if (sub) return base ? `${path.basename(sub)} · ${base}` : path.basename(sub)
  return base
}

export async function resolveWorktreeSubdirectory(
  api: { file: { list: (input: { location: { directory: string }; path?: string }) => Promise<unknown> } },
  worktreeDirectory: string,
  subpath?: string,
): Promise<string> {
  if (!subpath || subpath === "." || subpath === "/" || subpath.startsWith("..") || path.isAbsolute(subpath)) {
    return worktreeDirectory
  }
  return api.file.list({ location: { directory: worktreeDirectory }, path: subpath }).then(
    () => path.join(worktreeDirectory, subpath),
    () => worktreeDirectory,
  )
}
