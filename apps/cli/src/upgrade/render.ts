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

const purposes: Record<string, string> = {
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
	const lines = [
		"Software Factory upgrade",
		`  Your project uses  ${nameOf(from)}`,
		`  This copy has      ${nameOf(to)}`,
	];
	if (!isChanged)
		return [
			...lines,
			"",
			"The files in this folder already fit this version, so there is nothing to change.",
			"If the pull request with them is still open, its steps on GitHub are still to do.",
		].join("\n");

	lines.push(
		"",
		"Files in your project",
		...files.map((file) => {
			const { path, action } = file;
			const about = file.action === "conflict" ? file.reason : purposes[path];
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
		"Pinned versions",
		`  Factory: ${isMove ? `${from.revision.slice(0, 7)} to ${to.revision.slice(0, 7)}` : "the same"}`,
		...pins.map(({ name, change }) => `  ${printable(name)}: ${change}`),
		...(pins.length ? [] : ["  Team, agents and skills: the same"]),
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
		lines.push(
			"",
			"What you do afterwards, in this order",
			"  The upgrade only writes files on this computer. The rest is yours, and there is nothing to type here for it.",
			...steps.flatMap((step, index) =>
				renderStep(step, `Step ${index + 1} of ${steps.length}`),
			),
			"",
			"If you want to go back later",
			`  The version you have now may refuse what the new one has written to its records. So after step ${steps.length}, undoing the pull request is not always enough.`,
		);
	return lines.join("\n");
}

/** Every changed line, for somebody who wants to see all of it. */
export const renderLines = ({ files }: UpgradePlan) =>
	files
		.flatMap((file) =>
			"diff" in file ? [file.path, ...indent(file.diff.split("\n"))] : [],
		)
		.join("\n");
