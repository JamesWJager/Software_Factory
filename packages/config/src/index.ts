import { lstatSync, readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { z } from "zod";

const positiveInteger = z.number().int().positive();
const slug = z
	.string()
	.regex(/^(?!(?:sk-|ghp-|gho-|github-pat-|xox[baprs]-))[a-z][a-z0-9-]*$/);
const reference = z
	.string()
	.regex(/^(?!GITHUB_)(?!(?:AKIA|ASIA)[A-Z0-9]{16}$)[A-Z_][A-Z0-9_]*$/);

/** What Git allows, and nothing that could look like something else. */
const branchName = z
	.string()
	.max(200)
	.regex(/^[\w.@+-]+(\/[\w.@+-]+)*$/);

const size = (files: number, lines: number) =>
	z
		.strictObject({
			files: positiveInteger.default(files),
			lines: positiveInteger.default(lines),
		})
		.prefault({});

const app = (privateKeySecret: string) =>
	z.strictObject({
		appId: positiveInteger,
		privateKeySecret: reference.default(privateKeySecret),
	});

/** In the order JavaScript numbers them. */
export const weekdays = [
	"sunday",
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
] as const;
/** Not a default of the schema, so that it stays out of every project's file. */
export const defaultWeekStart = "monday" satisfies (typeof weekdays)[number];

export const defaultTeam = "fullstack-typescript";

export const projectConfigSchema = z
	.strictObject({
		version: z.literal(1).default(1),
		team: slug.default(defaultTeam),
		disabledAgents: z.array(slug).optional(),
		securityProfile: z
			.enum(["sandbox", "personal", "team", "enterprise"])
			.default("team"),
		autonomyLevel: z
			.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
			.default(1),
		execution: z
			.strictObject({
				provider: z.literal("claude-code").default("claude-code"),
				model: slug.optional(),
			})
			.prefault({}),
		budgets: z
			.strictObject({
				maxAttempts: positiveInteger.default(3),
				maxConcurrentImplementers: positiveInteger.optional(),
				maxConcurrentReviewers: positiveInteger.optional(),
				maxRuntimeSeconds: positiveInteger.optional(),
				maxTokensPerTicket: positiveInteger.optional(),
				maxCostPerTicket: z.number().positive().optional(),
				maxDisagreementRounds: positiveInteger.optional(),
				maxGeneratedTickets: positiveInteger.optional(),
				maxRequestsPerTicket: positiveInteger.optional(),
				maxWeeklyAiCost: z.number().positive().optional(),
				/** The day on which the weekly limit starts again. */
				weekStartsOn: z.enum(weekdays).optional(),
				maxMonthlyAiCost: z.number().positive().optional(),
				maxMonthlyInfrastructureCost: z.number().positive().optional(),
			})
			.prefault({}),
		/** Whether tickets and pull requests say what the work has cost so far. */
		showCosts: z.boolean().default(true),
		/**
		 * Whether an agent that had no part in a change may settle what its author
		 * and its reviewers cannot agree on. Otherwise a person does. Not a default,
		 * so that it stays out of every project's file.
		 */
		adjudication: z.boolean().optional(),
		/** How many problems of a kind pause the operation that causes them. */
		breakers: z
			.strictObject({
				failedImplementations: positiveInteger.default(5),
				failedChecks: positiveInteger.default(5),
				outages: positiveInteger.default(5),
				unresolvedDisputes: positiveInteger.default(3),
				failedVerifications: positiveInteger.default(1),
				createdTickets: positiveInteger.default(5),
				dailyAiCost: z.number().positive().optional(),
			})
			.prefault({}),
		/** The project's own checks on GitHub. Every check that runs has to pass. */
		checks: z
			.strictObject({
				/** Names of checks that must have run. */
				required: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
				/** Names of the workflows whose end the factory waits for. */
				workflows: z
					.array(z.string().trim().min(1).max(200))
					.max(50)
					.optional(),
			})
			.optional(),
		/** What happens to a finished pull request while others are merged. */
		pullRequests: z
			.strictObject({
				/** Whether it must contain the latest default branch before a merge. */
				requireUpToDate: z.boolean().default(false),
				/**
				 * How often the factory brings one up to date by itself, or has an
				 * agent settle a conflict.
				 */
				maxUpdates: positiveInteger.default(3),
				/**
				 * The branch into which the factory may merge by itself. Without it, the
				 * factory merges nothing, whatever the autonomy level is.
				 */
				mergeInto: branchName.optional(),
			})
			.optional(),
		/** The largest change of each size. Anything beyond medium is split up. */
		complexity: z
			.strictObject({
				trivial: size(1, 20),
				small: size(5, 200),
				medium: size(20, 800),
			})
			.refine(
				({ trivial, small, medium }) =>
					trivial.files <= small.files &&
					small.files <= medium.files &&
					trivial.lines <= small.lines &&
					small.lines <= medium.lines,
				"Sizes must not shrink",
			)
			.prefault({}),
		/** GitHub Apps. Implementation and review must not share one. */
		identities: z
			.strictObject({
				engineering: app("FACTORY_ENGINEERING_KEY").optional(),
				review: app("FACTORY_REVIEW_KEY").optional(),
			})
			.refine(
				({ engineering, review }) =>
					!engineering ||
					!review ||
					(engineering.appId !== review.appId &&
						engineering.privateKeySecret !== review.privateKeySecret),
				"Identities must differ",
			)
			.default({}),
		/** What may start work on a ticket for a person with write access. */
		authorization: z
			.strictObject({
				/**
				 * IDs of GitHub Apps that may pass on what a person with write access
				 * authorizes through them.
				 */
				viaApps: z.array(positiveInteger).min(1).max(10),
			})
			.optional(),
		credentials: z
			.strictObject({
				providerSecret: reference.optional(),
			})
			.default({}),
	})
	.refine(
		({ credentials, identities }) =>
			credentials.providerSecret === undefined ||
			![identities.engineering, identities.review].some(
				(identity) => identity?.privateKeySecret === credentials.providerSecret,
			),
		{
			error: "Agents must not receive an App key",
			path: ["credentials", "providerSecret"],
		},
	)
	.refine(
		({ authorization, identities }) =>
			![identities.engineering, identities.review].some(
				(identity) =>
					identity && authorization?.viaApps.includes(identity.appId),
			),
		{
			error: "The factory's own Apps cannot authorize work",
			path: ["authorization", "viaApps"],
		},
	);

export type ProjectConfig = z.infer<typeof projectConfigSchema>;

function parseYaml(source: string): unknown {
	try {
		const document = parseDocument(source);
		if (document.errors.length || document.warnings.length) throw Error();
		return document.toJS({ maxAliasCount: 0 });
	} catch {
		throw Error("Invalid project configuration YAML");
	}
}

const appIdOf = z
	.object({ appId: positiveInteger })
	.transform((app) => app.appId);
const otherProjectSchema = z.object({
	identities: z.object({
		engineering: appIdOf.optional().catch(undefined),
		review: appIdOf.optional().catch(undefined),
	}),
});
/**
 * The IDs of the Apps another project uses. Its factory can have another
 * version, so nothing else has to fit this one. What is unreadable names none.
 */
export function parseAppIds(
	source: string,
): z.infer<typeof otherProjectSchema>["identities"] {
	try {
		return otherProjectSchema.parse(parseYaml(source)).identities;
	} catch {
		return {};
	}
}

export function parseProjectConfig(source: string) {
	const input = parseYaml(source);
	const result = projectConfigSchema.safeParse(input);
	if (!result.success) {
		const paths = [
			...new Set(
				result.error.issues.map(({ code, path, message }) => {
					const place = path.join(".") || "root";
					// Only our own rules have words that cannot repeat the input.
					return code === "custom" ? `${place} (${message})` : place;
				}),
			),
		];
		throw Error(`Invalid project configuration at ${paths.join(", ")}`);
	}
	return result.data;
}

export function loadProjectConfig(path: string) {
	if (!lstatSync(path).isFile())
		throw Error("Project configuration is not a regular file");
	return parseProjectConfig(readFileSync(path, "utf8"));
}

export function projectConfigJsonSchema() {
	return z.toJSONSchema(projectConfigSchema, { io: "input" });
}
