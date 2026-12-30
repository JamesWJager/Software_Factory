import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import type { Compatibility } from "./compatibility.js";

/** Holds the App keys. Only trusted jobs, which run no agent's code, use it. */
export const trustedEnvironment = "factory-trusted";
/** Holds what agents need, which is never a GitHub credential. */
export const agentEnvironment = "factory-agents";
export const workflowPath = ".github/workflows/software-factory.yml";

/** Every credential the factory uses, and the one environment it belongs in. */
export function credentialsOf(config: ProjectConfig) {
	const { engineering, review } = config.identities;
	return [
		{
			name: engineering?.privateKeySecret,
			description: "Private key of the engineering App",
			environment: trustedEnvironment,
		},
		{
			name: review?.privateKeySecret,
			description: "Private key of the review App",
			environment: trustedEnvironment,
		},
		{
			name: config.credentials.providerSecret,
			description: "Execution provider credential",
			environment: agentEnvironment,
		},
	].flatMap(({ name, ...rest }) => (name ? [{ name, ...rest }] : []));
}

const checkoutAction =
	"actions/checkout@11d5960a326750d5838078e36cf38b85af677262";

export type EntryPoint = {
	compatibility: Pick<Compatibility, "repository" | "entryPoint">;
	/** The factory commit to run. */
	revision: string;
};

const minutes = z.number().int().min(1).max(360);
/** What a project may change: how long each job may take. */
export type Adjustments = { timeouts: Record<string, number> };

function workflow(
	{ compatibility, revision }: EntryPoint,
	{ timeouts }: Adjustments,
) {
	const job = (name: string, timeout: number, definition: object) => ({
		[name]: {
			"runs-on": "ubuntu-latest",
			"timeout-minutes": timeouts[name] ?? timeout,
			...definition,
		},
	});
	return {
		name: "Software Factory",
		on: { workflow_dispatch: {} },
		permissions: {},
		jobs: {
			...job("verify", 10, {
				permissions: { contents: "read" },
				steps: [
					{ uses: checkoutAction, with: { "persist-credentials": false } },
					{
						uses: `${compatibility.repository}/.github/actions/runtime@${revision}`,
						with: { revision, "entry-point": compatibility.entryPoint },
					},
				],
			}),
		},
	};
}

/**
 * The workflow a project gets. It only says when the factory runs, with which
 * credentials and at which revision. Everything else is in the runtime, so an
 * update changes one revision here.
 */
export const renderEntryPoint = (
	entryPoint: EntryPoint,
	adjustments: Adjustments = { timeouts: {} },
) =>
	`# Written by Software Factory. You may change the time limits. Run its setup for everything else.\n${stringify(workflow(entryPoint, adjustments))}`;

/**
 * Reads what a project adjusted, or names the first other difference from the
 * workflow setup writes. There are too many ways to let a credential out of a
 * workflow to list them, so anything but a permitted change is a problem.
 */
export function readAdjustments(
	text: string,
	entryPoint: EntryPoint,
): { adjustments: Adjustments } | { problem: string } {
	let found: unknown;
	try {
		found = parse(text);
	} catch {
		return { problem: "It is not a valid workflow" };
	}
	const parsed = z
		.looseObject({
			jobs: z.record(z.string(), z.looseObject({ "timeout-minutes": minutes })),
		})
		.safeParse(found);
	const timeouts = Object.fromEntries(
		Object.entries(parsed.data?.jobs ?? {}).map(([name, job]) => [
			name,
			job["timeout-minutes"],
		]),
	);
	const expected = parse(renderEntryPoint(entryPoint, { timeouts }));
	const place = firstDifference(expected, found);
	return place === undefined
		? { adjustments: { timeouts } }
		: { problem: `${place} is not what setup writes for this revision` };
}

function firstDifference(
	expected: unknown,
	found: unknown,
	path: string[] = [],
): string | undefined {
	if (isDeepStrictEqual(expected, found)) return undefined;
	const isParent = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null;
	if (isParent(expected) && isParent(found))
		for (const key of new Set([
			...Object.keys(expected),
			...Object.keys(found),
		])) {
			const place = firstDifference(expected[key], found[key], [...path, key]);
			if (place !== undefined) return place;
		}
	return path.join(".") || "It";
}
