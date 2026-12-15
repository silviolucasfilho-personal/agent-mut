// The pages of the Langfuse web interface that agent-mut links to: a trace, a session (the life of an issue, or an
// autonomous run) and the list of traces. Pure: the project id is read elsewhere (`LangfuseReader.projectId`).

export interface LangfuseProject {
  /** The Langfuse URL, such as `https://cloud.langfuse.com`. */
  baseUrl: string;
  projectId: string;
}

const projectRoot = (project: LangfuseProject): string => `${project.baseUrl.replace(/\/+$/, '')}/project/${encodeURIComponent(project.projectId)}`;

/** `{host}/project/{projectId}/traces`: every trace of the project. */
export const tracesUrl = (project: LangfuseProject): string => `${projectRoot(project)}/traces`;

/** `{host}/project/{projectId}/traces/{trace}`. */
export const traceUrl = (project: LangfuseProject, traceId: string): string => `${tracesUrl(project)}/${encodeURIComponent(traceId)}`;

/** `{host}/project/{projectId}/sessions/{session}`, the session URL-encoded: `owner/repo#12` holds a `/` and a `#`. */
export const sessionUrl = (project: LangfuseProject, session: string): string => `${projectRoot(project)}/sessions/${encodeURIComponent(session)}`;

/** The session of an autonomous run, `run:<run id>`. */
export const runUrl = (project: LangfuseProject, run: string): string => sessionUrl(project, `run:${run}`);
