const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
export function projectScope(project) {
  return nonempty(project?.id) && nonempty(project?.repo)
    ? JSON.stringify([project.id, project.repo])
    : null;
}
