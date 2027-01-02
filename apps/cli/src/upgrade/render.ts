import { namedPermissions } from "../../../../adapters/github/src/auth.js";
import { printable } from "../../../../packages/contracts/src/index.js";
import {
	configPath,
	lockPath,
	manifestPath,
} from "../../../../packages/installation/src/index.js";
import type { UpgradePlan } from "./plan.js";
import type { Step } from "./steps.js";
import type { Version } from "./versions.js";

/** A version the way people can tell it from others. */
export const nameOf = ({ runtime, revision, date }: Version) =>
	`${runtime}, ${revision.slice(0, 7)}${date && ` of ${date}`}`;

const indent = (lines: string[], by = "  ") => lines.map((line) => by + line);

const descriptions: Record<string, string> = {
	[configPath]: "your choices",
	[lockPath]: "the exact versions in use",
};
const actionNames = {
	create: "new",
	update: "changed",
	unchanged: "stays",
	conflict: "conflict",
};

function renderStep({ title, why, todo, commands, page }: Step, place: string) {
	return [
		"",
		`${place}: ${title}`,
		...indent([
			why,
			...(commands
				? ["Run this in the project's folder:", ...indent(commands)]
				: []),
			...todo.map((text) => `- ${text}`),
			...(page ? [`The page: ${page}`] : []),
		]),
	];
}

/** Everything an upgrade changes, for the person who decides about it. */
export function renderUpgrade(upgrade: UpgradePlan): string {
	const { from, to, files, pins, settings, switches, permissions, steps } =
		upgrade;
	const isMove = from.revision !== to.revision;
	const isChanged = files.some(({ action }) => action !== "unchanged");
	const listed = [
		"  The upgrade only writes files on this computer. The rest is yours, and there is nothing to type here for it.",
		...steps.flatMap((step, index) =>
			renderStep(step, `Step ${index + 1} of ${steps.length}`),
		),
		"",
		"If you want to go back later",
		`  The earlier version may refuse what the new one has written to its records. So after step ${steps.length}, undoing the pull request is not always enough.`,
	];
	const lines = [
		"Software Factory upgrade",
		`  Your project uses  ${nameOf(from)}`,
		`  This copy has      ${nameOf(to)}`,
	];
	if (!isChanged)
		return [
			...lines,
			"",
			upgrade.isInterrupted
				? "The files in this folder already fit this version. Only the factory's record of them is not finished, because an earlier run was interrupted."
				: "The files in this folder already fit this version, so there is nothing to change.",
			...(steps.length
				? [
						"",
						"Your default branch on GitHub still has the earlier version, as far as this folder knows. These are the steps, in this order. Go on where you stopped.",
						...listed,
					]
				: []),
		].join("\n");

	lines.push(
		"",
		"Files in your project",
		...files.map((file) => {
			const { path, action } = file;
			const about =
				file.action === "conflict" ? file.reason : descriptions[path];
			return `  ${actionNames[action].padEnd(9)}${path}${about ? ` (${about})` : ""}`;
		}),
	);
	if (upgrade.conflicts.length) {
		lines.push(
			"",
			"An upgrade would overwrite what somebody changed there, so it stops here and writes nothing.",
			"Undo the edit with Git, or delete the file to get a new one. Then run this again.",
			"You may always change your choices, and the time limits and comments of the workflow.",
		);
		return lines.join("\n");
	}
	lines.push(
		`  ${actionNames.update.padEnd(9)}${manifestPath} (what the factory wrote, for the next upgrade or a removal)`,
		"  Your choices, comments and time limits stay, and so does who may merge.",
		"",
		"Pinned versions, which your project keeps until the next upgrade",
		`  Factory: ${isMove ? `${from.revision.slice(0, 7)} to ${to.revision.slice(0, 7)}` : "the same"}`,
		...(pins ?? []).map(
			({ name, change }) => `  ${printable(name)}: ${printable(change)}`,
		),
		...(pins?.length
			? []
			: [
					`  Team, agents and skills: ${pins ? "the same" : "an interrupted run already wrote the new ones"}`,
				]),
	);
	if (upgrade.mergingBecomesPossible)
		lines.push(
			"",
			"Automatic merges: this upgrade does not turn them on",
			"  Your project is at level 4. So far that only showed the order in which pull requests get merged.",
			"  From this version on, the factory can merge its own pull requests by itself at level 4, without asking before each one.",
			"  It does not start with that by itself. People go on merging until you allow it, and you don't have to.",
			"  To allow it later, run the guide. In step 1, change what the factory does, choose level 4 again and answer the question after it. The guide shows what a merge can start, such as a deployment, and which rule of your repository has to be on.",
		);
	if (settings.length)
		lines.push(
			"",
			"New settings",
			`  You don't have to do anything. To change one, add it to ${configPath}.`,
			...settings.flatMap(({ name, question, default: value }) => [
				`  ${name}: ${value === null ? "not set" : JSON.stringify(value)}, until you choose`,
				...(question ? [`    ${question}`] : []),
			]),
		);
	if (permissions.length)
		lines.push(
			"",
			"New permissions",
			...permissions.map(
				({ identity, permissions: missing }) =>
					`  The ${identity} App needs ${namedPermissions(missing)}. A step below says how.`,
			),
		);
	if (switches.length)
		lines.push(
			"",
			"New switches",
			"  Each one is a variable of your repository that you set to false to stop something. Everything works without them.",
			...switches.map(({ name, stops }) => `  ${name} stops ${stops}`),
		);
	if (steps.length)
		lines.push("", "What you do afterwards, in this order", ...listed);
	return lines.join("\n");
}

/** Every changed line, for somebody who wants to see all of it. */
export const renderLines = ({ files }: UpgradePlan) =>
	files
		.flatMap((file) =>
			"diff" in file
				? [file.path, ...indent(file.diff.split("\n").map(printable))]
				: [],
		)
		.join("\n");
