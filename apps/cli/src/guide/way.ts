import { z } from "zod";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import {
	clearingLabel,
	mergeCheck,
} from "../../../../packages/contracts/src/index.js";
import { rulesetName } from "../../../../packages/installation/src/index.js";
import type { Project } from "./project.js";
import { configInUse } from "./pull-request.js";
import { isRuleOn, rulePause, whyNoLabel } from "./settings.js";
import { numbers, ticketsAtStart } from "./tickets.js";
import type { Walk } from "./walk.js";

/** How the factory's files get to the default branch. */
export type Way =
	| { kind: "push" }
	/** The factory can't answer the label, so the rule has to go off. */
	| { kind: "rule-off"; why: string }
	| {
			kind: "pull-request";
			needsLabel: boolean;
			/** Checks that the rules wait for, apart from the factory's. */
			required: string[];
			/** Ways to merge that the rules leave. Without any, all of them. */
			methods?: string[];
			/** Why the guide cannot finish it alone. */
			obstacle?: string;
	  };
/** A way on which the guide can do everything itself. */
export type OwnWay = Extract<Way, { kind: "pull-request" }>;

const ruleSchema = z.object({
	type: z.string(),
	ruleset_id: z.number().optional(),
	ruleset_source_type: z.string().optional(),
	parameters: z
		.object({
			required_approving_review_count: z.number().optional(),
			allowed_merge_methods: z.array(z.string()).optional(),
			required_status_checks: z
				.array(z.object({ context: z.string() }))
				.optional(),
		})
		.nullish(),
});
type Rule = z.infer<typeof ruleSchema>;

const nothingIfRefused = (error: unknown) => {
	if (error instanceof GitHubError) return undefined;
	throw error;
};

const blocking = ["pull_request", "required_status_checks", "merge_queue"];

/** The rules that refuse a push to the default branch from this person. */
async function rulesInTheWay({ client, branch }: Project) {
	// Without an answer, a push shows what GitHub thinks of it.
	const rules = await client
		.list(`/rules/branches/${encodeURIComponent(branch)}`, ruleSchema)
		.catch(nothingIfRefused);
	const isBypassed = async (id: number) => {
		const found = await client
			.get(
				`/rulesets/${id}`,
				z.object({ current_user_can_bypass: z.string().nullish() }),
			)
			.catch(nothingIfRefused);
		return ["always", "exempt"].includes(found?.current_user_can_bypass ?? "");
	};
	const known = new Map<number, boolean>();
	const found: Rule[] = [];
	for (const rule of rules ?? []) {
		if (!blocking.includes(rule.type)) continue;
		const id = rule.ruleset_id;
		if (id !== undefined) {
			if (!known.has(id)) known.set(id, await isBypassed(id));
			if (known.get(id)) continue;
		}
		found.push(rule);
	}
	return found;
}

const waitsForFactory = ({ parameters }: Rule) =>
	parameters?.required_status_checks?.some(
		({ context }) => context === mergeCheck,
	) ?? false;

/** Finds the way before anything is pushed, so that no push has to fail first. */
export async function wayTo(project: Project): Promise<Way> {
	const rules = await rulesInTheWay(project);
	if (!rules.length) return { kind: "push" };
	const waiting = rules.filter(waitsForFactory);
	const isFromAbove = waiting.some(
		({ ruleset_source_type: source }) => source !== "Repository",
	);
	const why =
		waiting.length && !isFromAbove ? await whyNoLabel(project) : undefined;
	if (why)
		return (await isRuleOn(project))
			? { kind: "rule-off", why }
			: {
					kind: "pull-request",
					needsLabel: false,
					required: [],
					obstacle: `a rule waits for the check "${mergeCheck}", which the factory can't report on this pull request yet`,
				};
	const allowed = rules.flatMap(
		({ parameters }) => parameters?.allowed_merge_methods ?? [],
	);
	const limits = rules.filter(
		({ parameters }) => parameters?.allowed_merge_methods,
	);
	const methods = [...new Set(allowed)].filter((method) =>
		limits.every(({ parameters }) =>
			parameters?.allowed_merge_methods?.includes(method),
		),
	);
	const needsApproval = rules.some(
		({ parameters }) => (parameters?.required_approving_review_count ?? 0) > 0,
	);
	const obstacle = isFromAbove
		? `the rule that waits for the factory comes from outside this repository, so an admin here can't let anything past it`
		: needsApproval
			? "somebody else has to approve it first"
			: rules.some(({ type }) => type === "merge_queue")
				? "GitHub merges them through a merge queue"
				: undefined;
	return {
		kind: "pull-request",
		needsLabel: waiting.length > 0 && !isFromAbove,
		required: rules
			.flatMap(({ parameters }) => parameters?.required_status_checks ?? [])
			.map(({ context }) => context)
			.filter((context) => context !== mergeCheck),
		...(limits.length && { methods }),
		...(obstacle && { obstacle }),
	};
}

/** A label reaches nobody in a public repository, and a start can cost money. */
const startsFactory =
	"Start the factory once, because GitHub does not tell it about labels in a public repository. As at every start, it also goes on with tickets that are already approved.";
/** Names the tickets that this start would go on with. */
async function nameTickets(walk: Walk, project: Project) {
	const config = await configInUse(project);
	const { goesOn } = config
		? await ticketsAtStart(project, config)
		: { goesOn: [] };
	if (goesOn.length)
		walk.warn(
			`The start also goes on with these tickets, and that costs money: ${numbers(goesOn)}.`,
		);
}

/** What the guide does on a way of its own, in the order it does it. */
const stepsOf = ({ needsLabel }: OwnWay, { branch, isPublic }: Project) => [
	"Open a pull request that holds only the factory's files.",
	"Wait until your project's own checks have passed.",
	...(needsLabel
		? [
				`Add the label ${clearingLabel} in your name. It lets these files in without a review by the factory.`,
				...(isPublic ? [startsFactory] : []),
			]
		: []),
	`Merge the pull request into ${branch}, and bring your folder up to date.`,
];
/** What a yes to this way includes, for the end of a question. */
export const included = (way: Way) =>
	way.kind !== "pull-request" || way.obstacle
		? ""
		: way.needsLabel
			? ", including the label and the merge"
			: ", including the merge";

/** Says how the files get to the default branch, before anybody says yes. */
export async function explainWay(walk: Walk, project: Project, way: Way) {
	const { branch } = project;
	if (way.kind === "push") return;
	if (way.kind === "rule-off") {
		walk.say(
			`Your rule "${rulesetName}" is on and would refuse these files on ${branch}. It takes only pull requests that the factory lets in. ${way.why}`,
		);
		walk.say(
			"So the rule has to be off for a moment. It goes off and comes back on, and that is how it should be. After your yes, this happens in three parts:",
		);
		return walk.list(
			rulePause.map((part, index) => `Part ${index + 1}: ${part}`),
		);
	}
	if (way.obstacle)
		return walk.say(
			`${branch} takes changes only through pull requests, and ${way.obstacle}. So I bring the files to a branch of their own, and then show you how to open and merge the pull request.`,
		);
	walk.say(
		`${branch} takes changes only through pull requests. With your yes, I do all of this for you:`,
	);
	walk.list(stepsOf(way, project));
	if (way.needsLabel && project.isPublic) await nameTickets(walk, project);
}
/** The same for a menu, which has no room for what a start can cost. */
export async function explainStart(walk: Walk, project: Project, way: OwnWay) {
	if (!way.needsLabel || !project.isPublic) return;
	walk.say(`If you let me finish it, this is a part of it: ${startsFactory}`);
	await nameTickets(walk, project);
}
