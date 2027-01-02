import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Settlement } from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { type Change, printable } from "../../contracts/src/index.js";
import {
	type AgentAnswer,
	answerSchemas,
	changeFile,
	type Dispute,
	type ExecutionReport,
	type ExecutionRequest,
	exceededLimit,
	executionReportSchema,
	type Finding,
	largestChange,
	reportFile,
	usedUp,
} from "../../execution/src/index.js";
import { megabyte } from "../../git/src/index.js";
import { assessChange } from "../../policy/src/index.js";
import { NeedsPerson, Refusal, readChange } from "./change.js";

/** What a trusted job may act on after a run. */
export type Verdict = {
	/** For the budget. An agent's job reported the use, nobody measured it. */
	settlement: Settlement;
} & (
	| {
			status: "accepted";
			title: string;
			description: string;
			/** Findings that the author does not follow. */
			disputes: Dispute[];
			change: Change;
			size: { files: number; lines: number };
			/** Files that both sides of a merge had changed. */
			conflicts: string[];
			/** What a person has to approve before this can be merged. */
			approval: ReturnType<typeof assessChange>;
	  }
	/** Nobody has judged the findings. They only have the agreed form. */
	| { status: "reviewed"; summary: string; findings: Finding[] }
	/** Nobody has checked yet that they cover exactly what was asked. */
	| {
			status: "adjudicated";
			summary: string;
			decisions: Extract<AgentAnswer, { status: "adjudicated" }>["decisions"];
	  }
	/** The author stands by the change as it is. */
	| { status: "disputed"; disputes: Dispute[] }
	/** Other tickets have to come first. */
	| { status: "blocked"; by: number[]; reason: string }
	| {
			status: "rejected" | "infrastructure-failure";
			reason: string;
			/** Another run would end in the same way. */
			needsPerson?: true;
	  }
);

/** Several times what the longest allowed answer takes. */
const largestReport = megabyte;

/**
 * Checks what an agent's job left behind, in a job that agents cannot reach.
 * Everything in `output` may be forged. Nothing in it is executed, and only a
 * change this accepts may be published. `request`, `config` and the checkout
 * `source` have to come from the trusted job itself.
 */
export async function validateRun(options: {
	output: string;
	source: string;
	request: ExecutionRequest;
	config: ProjectConfig;
}): Promise<Verdict> {
	const { request, config } = options;
	const [output, source] = [options.output, options.source].map((path) =>
		resolve(path),
	) as [string, string];
	const settle = (
		outcome: Settlement["outcome"],
		{ usage, estimated }: Pick<ExecutionReport, "usage" | "estimated">,
	): Settlement => ({
		runId: request.runId,
		outcome,
		usage,
		...(estimated && { estimated }),
	});
	const nothingKnown = { usage: "unknown" } as const;

	const files = readdirSync(output);
	if (!files.includes(reportFile))
		return {
			status: "infrastructure-failure",
			settlement: settle("infrastructure-failure", nothingKnown),
			reason: "The run left no report",
		};

	let spent: Pick<ExecutionReport, "usage" | "estimated"> = nothingKnown;
	try {
		for (const name of files)
			if (![reportFile, changeFile].includes(name))
				throw new Refusal(
					`The run left a file nobody asked for: ${printable(name)}`,
				);
		const report = readReport(output, request);
		spent = report;
		const { outcome, hasChange } = report;
		if (outcome !== "succeeded")
			return {
				status: outcome,
				settlement: settle(outcome, spent),
				reason: report.reason ?? "The run gave no reason",
			};

		const exceeded = exceededLimit(report.usage, request.limits);
		if (exceeded) throw new Refusal(usedUp(exceeded));
		if (!report.answer)
			throw new Refusal("The run succeeded without an answer");
		const { data: answer } = answerSchemas[request.task].safeParse(
			report.answer,
		);
		if (!answer) throw new Refusal("The answer belongs to another task");
		if (hasChange && !request.canEdit)
			throw new Refusal("The run was not allowed to change anything");
		const settlement = settle("succeeded", spent);
		if (answer.status === "reviewed") {
			if (hasChange) throw new Refusal("The review left a change");
			const { summary, findings } = answer;
			return { status: "reviewed", settlement, summary, findings };
		}
		if (answer.status === "adjudicated") {
			if (hasChange) throw new Refusal("The decision left a change");
			const { summary, decisions } = answer;
			return { status: "adjudicated", settlement, summary, decisions };
		}
		if (answer.status === "disputed") {
			if (hasChange)
				throw new Refusal("The run disputes all findings but left a change");
			return { status: "disputed", settlement, disputes: answer.disputes };
		}
		if (answer.status === "blocked") {
			if (hasChange) throw new Refusal("The run is blocked but left a change");
			const { by, reason } = answer;
			if (by.includes(request.ticket))
				throw new Refusal("The ticket cannot wait for itself");
			return { status: "blocked", settlement, by, reason };
		}
		if (!hasChange) throw new Refusal("The run finished without a change");
		if (requireFile(output, changeFile).size > largestChange * 2)
			throw new Refusal("The change is far larger than its files may be");
		const { change, size, conflicts } = await readChange(
			source,
			{ ...request, kept: "kept" in answer ? answer.kept : undefined },
			join(output, changeFile),
			config.complexity.medium,
		);
		return {
			status: "accepted",
			settlement,
			title: answer.title,
			description: answer.description,
			disputes: "disputes" in answer ? answer.disputes : [],
			change,
			size,
			conflicts,
			approval: assessChange(
				config,
				change.files.map(({ path }) => path),
			),
		};
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return {
			status: "rejected",
			settlement: settle("rejected", spent),
			reason: error.message,
			...(error instanceof NeedsPerson && { needsPerson: true }),
		};
	}
}

function requireFile(output: string, name: string) {
	const found = lstatSync(join(output, name), { throwIfNoEntry: false });
	if (!found?.isFile()) throw new Refusal(`${name} is not a file of the run`);
	return found;
}

function readReport(output: string, request: ExecutionRequest) {
	const { size } = requireFile(output, reportFile);
	const malformed = "The report does not have the agreed form";
	if (size > largestReport) throw new Refusal(malformed);
	let content: unknown;
	try {
		content = JSON.parse(readFileSync(join(output, reportFile), "utf8"));
	} catch {
		throw new Refusal(malformed);
	}
	const { data: report } = executionReportSchema.safeParse(content);
	if (!report) throw new Refusal(malformed);
	if (report.runId !== request.runId)
		throw new Refusal("The report belongs to another run");
	return report;
}
