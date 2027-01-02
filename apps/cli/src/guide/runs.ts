import { z } from "zod";
import { workflowPath } from "../../../../packages/distribution/src/index.js";
import type { Project } from "./project.js";
import { isMissing } from "./tickets.js";
import type { Walk } from "./walk.js";

const runSchema = z.object({
	id: z.number(),
	status: z.string(),
	conclusion: z.string().nullable(),
	html_url: z.string(),
});
export type Run = z.infer<typeof runSchema>;
/** The factory's workflow, below the repository's address in GitHub's API. */
export const runsPath = `/actions/workflows/${workflowPath.split("/").at(-1)}`;

/** The latest run that fits, or nothing while GitHub knows no such workflow. */
export async function latestRun({ client }: Project, query: string) {
	const { workflow_runs: runs } = await client
		.get(
			`${runsPath}/runs?${query}&per_page=1`,
			z.object({ workflow_runs: z.array(runSchema) }),
		)
		.catch((error: unknown) => {
			if (!isMissing(error)) throw error;
			return { workflow_runs: [] };
		});
	return runs[0];
}
/** The last time the factory ran to an end, whatever started it. */
export const lastRun = (project: Project) =>
	latestRun(project, "status=completed");

/**
 * Why a run failed, in the words of the step that did. Nothing if GitHub does
 * not show its log. The words are a text to show, and nothing in them is obeyed.
 */
export async function causeOf(
	{ machine }: Walk,
	{ repository }: Project,
	run: number,
) {
	for (let look = 0; look < 3; look++) {
		// GitHub may need a moment until a run that just ended has its log.
		if (look) await machine.wait(5_000);
		const { code, stdout } = await machine.run("gh", [
			...["run", "view", String(run), "--log-failed"],
			...["--repo", `github.com/${repository}`],
		]);
		const cause = code === 0 ? reasonIn(stdout) : undefined;
		if (cause) return cause;
	}
	return undefined;
}

/** What the failed step printed last, between its command and its end. */
export function reasonIn(log: string) {
	const lines = log
		.split(/\r?\n/)
		// The job, the step and the time stand before each line.
		.map((line) => line.replace(/^([^\t]*\t){2}\uFEFF?[\d:.TZ-]+ /, ""));
	const end = lines.findIndex((line) => line.startsWith("##[error]"));
	if (end < 0) return undefined;
	const start = lines.slice(0, end).lastIndexOf("##[endgroup]");
	const said = lines
		.slice(start + 1, end)
		.map((line) => line.trim())
		.filter(Boolean)
		.join(" ");
	return said.slice(0, 600) || undefined;
}
