import { parse, stringify } from "yaml";
import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import type { Release } from "./release.js";

/** Holds the App keys. Only trusted jobs, which run no agent's code, use it. */
export const trustedEnvironment = "factory-trusted";
/** Holds what agents need, which is never a GitHub credential. */
export const agentEnvironment = "factory-agents";
export const workflowPath = ".github/workflows/software-factory.yml";

const checkoutAction = "actions/checkout";
const checkoutRevision = "11d5960a326750d5838078e36cf38b85af677262";
const runner = "ubuntu-latest";
const runtimeAction = ({ repository }: Pick<Release, "repository">) =>
	`${repository}/.github/actions/runtime`;

type Source = Pick<Release, "repository" | "entryPoint">;

/**
 * The workflow a project gets. It only says when the factory runs, with which
 * credentials and at which revision. Everything else is in the runtime, so an
 * update changes one revision here.
 */
export function renderEntryPoint({
	release,
	revision,
}: {
	release: Source;
	revision: string;
}) {
	const workflow = {
		name: "Software Factory",
		on: { workflow_dispatch: {} },
		permissions: {},
		jobs: {
			verify: {
				"runs-on": runner,
				"timeout-minutes": 10,
				permissions: { contents: "read" },
				steps: [
					{
						uses: `${checkoutAction}@${checkoutRevision}`,
						with: { "persist-credentials": false },
					},
					{
						uses: `${runtimeAction(release)}@${revision}`,
						with: { revision, "entry-point": release.entryPoint },
					},
				],
			},
		},
	};
	return `# Written by Software Factory. Run its setup to update this file.\n${stringify(workflow)}`;
}

const environmentSchema = z.union([
	z.string(),
	z.looseObject({ name: z.string() }).transform(({ name }) => name),
]);
const stepSchema = z.looseObject({
	uses: z.string().optional(),
	run: z.string().optional(),
	with: z.record(z.string(), z.unknown()).optional(),
});
const jobSchema = z.looseObject({
	environment: environmentSchema.optional(),
	permissions: z.unknown(),
	"runs-on": z.unknown(),
	uses: z.string().optional(),
	steps: z.array(stepSchema).default([]),
});
type Job = z.infer<typeof jobSchema>;
const workflowSchema = z.looseObject({
	on: z.union([
		z.string().transform((name) => [name]),
		z.array(z.string()),
		z.record(z.string(), z.unknown()).transform(Object.keys),
	]),
	permissions: z.unknown(),
	jobs: z.record(z.string(), jobSchema),
});

/** Events whose jobs run with the workflow of the default branch. */
const trustedEvents = [
	"workflow_dispatch",
	"repository_dispatch",
	"schedule",
	"issues",
	"issue_comment",
	"pull_request_target",
];
/** Actions that only move files, and never run what is in them. */
const inertActions = [
	checkoutAction,
	"actions/upload-artifact",
	"actions/download-artifact",
];

function grantsMoreThanReading(permissions: unknown) {
	const parsed = z
		.strictObject({ contents: z.literal("read").optional() })
		.safeParse(permissions);
	return !parsed.success;
}

/**
 * Says how an entry point breaks the boundaries between credentials, or uses
 * another runtime than the project pinned. A project may edit its workflow, so
 * this looks at what it does rather than whether it changed.
 */
export function assessEntryPoint(
	text: string,
	{
		release,
		revision,
		config,
	}: { release: Source; revision: string; config: ProjectConfig },
): string[] {
	let parsed: ReturnType<typeof workflowSchema.safeParse>;
	try {
		parsed = workflowSchema.safeParse(parse(text));
	} catch {
		return ["It is not a valid workflow"];
	}
	if (!parsed.success) return ["It is not a valid workflow"];
	const { jobs, on, permissions, ...rest } = parsed.data;
	const { engineering, review } = config.identities;
	const appKeys = [engineering, review].map((app) => app?.privateKeySecret);
	const environmentOf = new Map<string | undefined, string>([
		...appKeys.map((name) => [name, trustedEnvironment] as const),
		[config.credentials.providerSecret, agentEnvironment],
	]);
	const problems: string[] = [];
	for (const event of on)
		if (!trustedEvents.includes(event))
			problems.push(`It starts on ${event}, which runs a proposed workflow`);
	if (JSON.stringify(permissions) !== "{}")
		problems.push("It grants GitHub permissions to every job");

	const checkSecrets = (part: unknown, environment: string | undefined) => {
		const source = JSON.stringify(part) ?? "";
		const rest = source.replace(
			/\bsecrets\.([A-Za-z_]\w*)/g,
			(_match, name: string) => {
				const expected = environmentOf.get(name);
				if (expected === undefined)
					problems.push(`${name} is used, which the factory does not need`);
				else if (expected !== environment)
					problems.push(`${name} is used outside ${expected}`);
				return "";
			},
		);
		if (/\$\{\{[^}]*\bsecrets\b/.test(rest) || /"secrets":/.test(rest))
			problems.push("It reads secrets without naming them");
		if (/\bgithub\s*(\.\s*token|\[)|toJSON\(\s*github\s*\)/i.test(rest))
			problems.push("GITHUB_TOKEN is used, which the factory does not need");
	};
	checkSecrets(rest, undefined);
	for (const [name, job] of Object.entries(jobs)) {
		checkSecrets(job, job.environment);
		problems.push(
			...assessJob(job, release, revision).map(
				(problem) => `Job ${name} ${problem}`,
			),
		);
	}
	return problems;
}

function assessJob(job: Job, release: Source, revision: string) {
	const problems: string[] = [];
	const isTrusted = job.environment === trustedEnvironment;
	if (job.uses !== undefined) problems.push("calls another workflow");
	if (job.permissions !== undefined && grantsMoreThanReading(job.permissions))
		problems.push("grants GitHub permissions beyond reading files");
	if (isTrusted && job["runs-on"] !== runner)
		problems.push(`runs on a machine that may be shared, not ${runner}`);
	for (const step of job.steps) {
		if (step.run !== undefined && isTrusted)
			problems.push("runs commands beside the App keys");
		if (step.uses === undefined) continue;
		const [action = "", pin = ""] = step.uses.split("@");
		if (step.uses.startsWith(".")) {
			problems.push("runs code of the project as an action");
			continue;
		}
		if (!/^[a-f0-9]{40}$/.test(pin))
			problems.push(`uses ${action}, which is not pinned to a commit`);
		if (action.toLowerCase() === runtimeAction(release).toLowerCase()) {
			if (pin !== revision || step.with?.revision !== revision)
				problems.push("uses another factory revision than the lockfile");
			continue;
		}
		if (isTrusted && !inertActions.includes(action))
			problems.push("runs another action beside the App keys");
		if (action !== checkoutAction) continue;
		if (step.with?.["persist-credentials"] !== false)
			problems.push("leaves GitHub credentials on disk after a checkout");
		if (isTrusted && (step.with?.ref ?? step.with?.repository) !== undefined)
			problems.push("checks out another revision beside the App keys");
	}
	return problems;
}
