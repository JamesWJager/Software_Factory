import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	approvalCategories,
	assessChange,
	categorize,
	type ProtectedCategory,
} from "../../policy/src/index.js";

/** What routing needs to know about a specialist on the project's team. */
export type Candidate = { id: string; tasks: string[]; capabilities: string[] };
export type TicketText = {
	title: string;
	body: string;
	author: string;
};

const sizes = ["trivial", "small", "medium", "large"] as const;
export type Complexity = (typeof sizes)[number];
const risks = ["low", "elevated", "critical"] as const;
export type Risk = (typeof risks)[number];

const name = z.string().regex(/^[a-z][a-z0-9-]*$/);
/**
 * A model's assessment of a ticket. It is untrusted: it can add detail and raise
 * the risk, but the rules decide what it may change.
 */
const riskSchema = z.enum(risks);
const recommendationSchema = z.strictObject({
	estimate: z.strictObject({
		files: z.array(z.string().min(1)).max(500),
		linesChanged: z.number().int().nonnegative(),
		/** How much of the system the change affects. */
		reach: z.enum(["local", "module", "system"]),
		tests: z.enum(["none", "unit", "integration"]),
		/** Capabilities the work needs, such as `react` or `database`. */
		expertise: z.array(name),
		risk: riskSchema,
		/** Tokens the whole ticket is likely to use. */
		tokens: z.number().int().nonnegative().optional(),
	}),
	lead: name.optional(),
	/** One plain question for the reporter: no links, mentions or markup. */
	question: z
		.string()
		.max(300)
		.regex(/^(?!.*(?:\/\/|www\.))[\p{L}\p{N} .,;:'"’“”()%$€£+/–-]+\?$/u)
		.optional(),
});
export type Recommendation = z.infer<typeof recommendationSchema>;

export { coverReview } from "./reviewers.js";
export {
	prerequisiteName,
	type TriageDecision,
	triageTicket,
} from "./triage.js";

/** `assessed` says whether the model's assessment shaped the answer. */
export type Routing = { assessed: boolean } & (
	| { kind: "unclear"; returnTo: string; question: string }
	| {
			kind: "decompose";
			complexity: "large";
			risk: Risk;
			humanApproval: boolean;
			reasons: string[];
	  }
	| { kind: "human"; reason: string }
	| {
			kind: "assigned";
			complexity: Exclude<Complexity, "large">;
			risk: Risk;
			/** Policy or critical risk already shows a human must approve this. */
			humanApproval: boolean;
			lead: string;
			collaborators: string[];
			/** Whether a model's choice of lead was followed. */
			basis: "recommended" | "rules";
			reasons: string[];
	  }
);

const largest = <T extends string>(order: readonly T[], values: T[]) =>
	order[Math.max(...values.map((value) => order.indexOf(value)))] as T;

/** Most specific first: a React file needs React expertise, not just types. */
const pathExpertise: [RegExp, string][] = [
	[/\.(sql|prisma)$/, "database"],
	[/(^|\/)next\.config\.[a-z]+$/, "nextjs"],
	[/\.[jt]sx$/, "react"],
	[
		/\.(controller|module|service|guard|interceptor|resolver|gateway|pipe)\.ts$/,
		"nestjs",
	],
	[/\.(css|scss|sass|less)$/, "css"],
	[/\.[cm]?ts$/, "typescript"],
];
/** The capability a change to this file calls for, judged by its name. */
export function expertiseFor(path: string): string[] {
	if (categorize(path).includes("database-migration")) return ["database"];
	const match = pathExpertise.find(([pattern]) =>
		pattern.test(path.toLowerCase()),
	);
	return match ? [match[1]] : [];
}

/** Categories where a mistake can expose data, lose it or stop a release. */
const criticalCategories: ProtectedCategory[] = [
	"security-control",
	"database-migration",
	"delivery",
	"unverifiable-path",
];

function assessRisk(
	config: ProjectConfig,
	files: string[],
	suggested: Risk,
): { risk: Risk; humanApproval: boolean; reasons: string[] } {
	// Risk is about harm, so it does not depend on what the project protects.
	const categories = [...new Set(files.flatMap(categorize))].filter(
		(category) => category !== "any-change",
	);
	const risk = largest(risks, [
		suggested,
		categories.some((category) => criticalCategories.includes(category))
			? "critical"
			: categories.length
				? "elevated"
				: "low",
	]);
	const approvalRequired =
		approvalCategories(config).includes("any-change") ||
		(files.length > 0 && assessChange(config, files).approvalRequired);
	return {
		risk,
		humanApproval: approvalRequired || risk === "critical",
		reasons: categories.map((category) => `Likely changes: ${category}`),
	};
}

function assessComplexity(
	{ complexity, budgets }: ProjectConfig,
	{ linesChanged, reach, tests, tokens = 0 }: Recommendation["estimate"],
	files: string[],
	expertise: string[],
): { complexity: Complexity; reasons: string[] } {
	const bySize =
		(["trivial", "small", "medium"] as const).find(
			(size) =>
				files.length <= complexity[size].files &&
				linesChanged <= complexity[size].lines,
		) ?? "large";
	const factors: [Complexity, string][] = [
		[bySize, `About ${linesChanged} lines in ${files.length} files`],
	];
	if (reach === "module") factors.push(["small", "Affects a whole module"]);
	if (reach === "system") factors.push(["medium", "Affects several parts"]);
	if (tests === "integration")
		factors.push(["small", "Needs integration tests"]);
	if (expertise.length > 2)
		factors.push(["medium", `Needs ${expertise.join(", ")}`]);
	if (tokens > (budgets.maxTokensPerTicket ?? Number.POSITIVE_INFINITY))
		factors.push(["large", "Needs more tokens than a ticket may use"]);
	return {
		complexity: largest(
			sizes,
			factors.map(([size]) => size),
		),
		reasons: factors.map(([, reason]) => reason),
	};
}

/** The implementer covering most, then the most needed, with least to spare. */
function bestFor(expertise: string[], implementers: Candidate[]) {
	const matched = (agent: Candidate) =>
		agent.capabilities.filter((c) => expertise.includes(c)).length;
	const first = (agent: Candidate) =>
		expertise.findIndex((c) => agent.capabilities.includes(c));
	return implementers
		.filter((agent) => matched(agent) > 0)
		.sort(
			(a, b) =>
				matched(b) - matched(a) ||
				first(a) - first(b) ||
				a.capabilities.length - b.capabilities.length,
		)[0];
}

function chooseTeam(
	expertise: string[],
	implementers: Candidate[],
	suggested: string | undefined,
) {
	const rules =
		bestFor(expertise, implementers) ??
		implementers.find((agent) => agent.capabilities.includes("general"));
	const recommended = implementers.find(
		(agent) =>
			agent.id === suggested &&
			(!expertise.length ||
				agent.capabilities.some((c) => expertise.includes(c))),
	);
	const lead = recommended ?? rules;
	if (!lead) return undefined;
	const collaborators: string[] = [];
	let missing = expertise.filter((c) => !lead.capabilities.includes(c));
	for (;;) {
		const helper = bestFor(missing, implementers);
		if (!helper) break;
		collaborators.push(helper.id);
		missing = missing.filter((c) => !helper.capabilities.includes(c));
	}
	const basis = recommended ? ("recommended" as const) : ("rules" as const);
	return { lead: lead.id, collaborators, basis };
}

const defaultQuestion =
	"What should be true when this is done? Please add acceptance criteria that someone could check.";
/** Whether the criteria section says something, up to the next heading. */
function hasCriteria(body: string) {
	const [, section = ""] =
		/^[\s#*_]*acceptance criteria\b[\s:*_]*([\s\S]*)/im.exec(body) ?? [];
	const [criteria = ""] = section.split(/^#{1,6}\s/m);
	return criteria.split("\n").some((line) => {
		const content = line.replace(/^\s*([-*+]|\d+[.)])?\s*(\[[ x]?\])?\s*/i, "");
		return (
			/\p{L}{2,}/u.test(content) &&
			!/^[\W_]*(no response|none|n\/a|tbd|todo)[\W_]*$/i.test(content)
		);
	});
}

/** Files and folders a ticket names, in code formatting, links or plain text. */
function namedFiles(body: string) {
	const quoted = [...body.matchAll(/`([^`\s]+)`/g)].map((m) => m[1] ?? "");
	const words = body
		.split(/[\s`"'()[\]<>,]+/)
		.filter((word) => !word.includes("://") && /\/|\.\w+/.test(word));
	const paths = [...quoted, ...words].map((word) =>
		word.replace(/[.,:;!?]+$/, "").replace(/:\d+(:\d+)?$|^\.?\/|\/$/g, ""),
	);
	return [...new Set(paths)].filter((path) => /\w/.test(path));
}

/** Frameworks as people write them, next to the capability they stand for. */
const spellings: [RegExp, string][] = [
	[/\bnext\.js\b/g, "nextjs"],
	[/\bnest\.js\b/g, "nestjs"],
	[/\breact\.js\b/g, "react"],
];
/** Lets a warning count even when the rest of the assessment is unusable. */
function warnedRisk(input: unknown): Risk {
	const warning = z.object({ estimate: z.object({ risk: riskSchema }) });
	const parsed = warning.safeParse(input);
	return parsed.success ? parsed.data.estimate.risk : "low";
}

/**
 * Decides who should work on a ticket and how much care it needs. Rules decide
 * first: a usable recommendation refines the answer, and without one the same
 * ticket, team and configuration always give the same answer.
 */
export function routeTicket(
	config: ProjectConfig,
	team: Candidate[],
	ticket: TicketText,
	input?: unknown,
): Routing {
	if (!hasCriteria(ticket.body))
		return {
			kind: "unclear",
			assessed: false,
			returnTo: ticket.author,
			question: defaultQuestion,
		};
	const parsed = recommendationSchema.safeParse(input);
	const recommendation = parsed.success ? parsed.data : undefined;
	if (recommendation?.question)
		return {
			kind: "unclear",
			assessed: true,
			returnTo: ticket.author,
			question: recommendation.question,
		};

	const assessed = recommendation !== undefined;
	const implementers = team.filter((a) => a.tasks.includes("implement"));
	const estimate = recommendation?.estimate;
	const named = namedFiles(ticket.body);
	const likely = estimate?.files ?? [];
	const files = [...new Set([...named, ...likely])];
	// Only words the team has a specialist for count, so text cannot add others.
	const known = new Set(implementers.flatMap((a) => a.capabilities));
	const text = spellings.reduce(
		(result, [written, capability]) => result.replace(written, capability),
		`${ticket.title}\n${ticket.body}`.toLowerCase(),
	);
	const words = new Set(text.split(/[^a-z0-9-]+/));
	const mentioned = [...known].filter((c) => c !== "general" && words.has(c));
	const expertise = [
		...new Set([
			...(estimate?.expertise ?? mentioned),
			...files.flatMap(expertiseFor),
		]),
	].filter((c) => known.has(c));

	const risk = assessRisk(config, files, warnedRisk(input));
	const size = estimate
		? assessComplexity(
				config,
				estimate,
				// A word such as "and/or" may be a path, but adds no file to change.
				files.filter((f) => likely.includes(f) || /\.\w+$/.test(f)),
				expertise,
			)
		: {
				complexity: "medium" as const,
				reasons: ["No usable estimate, so assumed medium"],
			};
	const reasons = [...size.reasons, ...risk.reasons];
	if (size.complexity === "large")
		return {
			kind: "decompose",
			assessed,
			complexity: "large",
			risk: risk.risk,
			humanApproval: risk.humanApproval,
			reasons,
		};
	const chosen = chooseTeam(expertise, implementers, recommendation?.lead);
	if (!chosen)
		return {
			kind: "human",
			assessed,
			reason: "No agent on the team fits this work",
		};
	const needsHelp =
		size.complexity === "trivial" && chosen.collaborators.length;
	return {
		kind: "assigned",
		assessed,
		complexity: needsHelp ? "small" : size.complexity,
		risk: risk.risk,
		humanApproval: risk.humanApproval,
		...chosen,
		reasons,
	};
}
