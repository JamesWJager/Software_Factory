import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Settlement } from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { Change } from "../../contracts/src/index.js";
import {
	changeFile,
	type ExecutionReport,
	type ExecutionRequest,
	exceededLimit,
	executionReportSchema,
	limitNames,
	reportFile,
} from "../../execution/src/index.js";
import { megabyte } from "../../git/src/index.js";
import { assessChange } from "../../policy/src/index.js";
import { Refusal, readChange } from "./change.js";

/** What a trusted job may act on after a run. */
export type Verdict = {
	/** For the budget. An agent's job reported the use, nobody measured it. */
	settlement: Settlement;
} & (
	| {
			status: "accepted";
			title: string;
			description: string;
			change: Change;
			size: { files: number; lines: number };
			/** What a person has to approve before this can be merged. */
			approval: ReturnType<typeof assessChange>;
	  }
	/** Other tickets have to come first. */
	| { status: "blocked"; by: number[]; reason: string }
	| { status: "rejected" | "infrastructure-failure"; reason: string }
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
				throw new Refusal(`The run left a file nobody asked for: ${name}`);
		const report = readReport(output, request);
		spent = report;
		const { outcome, answer, hasChange } = report;
		if (outcome !== "succeeded")
			return {
				status: outcome,
				settlement: settle(outcome, spent),
				reason: report.reason ?? "The run gave no reason",
			};

		const exceeded = exceededLimit(report.usage, request.limits);
		if (exceeded)
			throw new Refusal(`It used up the ${limitNames[exceeded]} it was given`);
		if (!answer) throw new Refusal("The run succeeded without an answer");
		if (hasChange && !request.canEdit)
			throw new Refusal("The run was not allowed to change anything");
		const settlement = settle("succeeded", spent);
		if (answer.status === "blocked") {
			if (hasChange) throw new Refusal("The run is blocked but left a change");
			const { by, reason } = answer;
			if (by.includes(request.ticket))
				throw new Refusal("The ticket cannot wait for itself");
			return { status: "blocked", settlement, by, reason };
		}
		if (!hasChange) throw new Refusal("The run finished without a change");
		requireFile(output, changeFile);
		const { change, lines } = await readChange(
			source,
			request.base,
			join(output, changeFile),
		);
		const size = { files: change.files.length, lines };
		requireSize(size, config);
		return {
			status: "accepted",
			settlement,
			title: answer.title,
			description: answer.description,
			change,
			size,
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

function requireSize(
	{ files, lines }: { files: number; lines: number },
	{ complexity: { medium } }: ProjectConfig,
) {
	if (files > medium.files)
		throw new Refusal(
			`It changes ${files} files, and the project allows ${medium.files}`,
		);
	if (lines > medium.lines)
		throw new Refusal(
			`It changes ${lines} lines, and the project allows ${medium.lines}`,
		);
}
