import { z } from "zod";
import {
	type IdentityName,
	type Level,
	missingPermissions,
} from "../../../../adapters/github/src/auth.js";
import {
	type ProjectConfig,
	projectConfigJsonSchema,
} from "../../../../packages/config/src/index.js";
import { settings } from "../../../../packages/onboarding/src/index.js";
import { switches } from "../../../../packages/switches/src/index.js";

/** Where a version of the factory says what it needs. */
const settingsPath = "schemas/project-config.schema.json";
const switchesPath = "packages/switches/src/index.ts";
const permissionsPath = "adapters/github/src/auth.ts";

type Read = (path: string) => Promise<string | undefined>;
type Permissions = Record<string, Level>;

const sectionSchema = z.looseObject({
	default: z.unknown(),
	properties: z.record(z.string(), z.unknown()).optional(),
});
/** Every setting of a configuration schema with its default, by its full name. */
function settingsOf(
	schema: unknown,
	path: string[] = [],
): Map<string, unknown> {
	const { properties, default: value } = sectionSchema.parse(schema);
	return properties
		? new Map(
				Object.entries(properties).flatMap(([name, part]) => [
					...settingsOf(part, [...path, name]),
				]),
			)
		: new Map([[path.join("."), value]]);
}

const questions = new Map(
	Object.values(settings).map((setting) => [setting.path.join("."), setting]),
);

/** What somebody can choose now and could not before, and what holds until then. */
async function newSettings(read: Read) {
	const before = settingsOf(JSON.parse((await read(settingsPath)) ?? "{}"));
	return [...settingsOf(projectConfigJsonSchema())]
		.filter(([name]) => !before.has(name))
		.map(([name, value]) => {
			const known = questions.get(name);
			const unset = known && "unset" in known ? known.unset : undefined;
			return {
				name,
				...(known && { question: known.question }),
				default: value === undefined ? (unset ?? null) : value,
			};
		});
}

/**
 * The permissions an earlier version asks GitHub for. They stand only in its
 * code, and a commit never changes. A test reads the current ones the same way,
 * so it fails when that code moves or looks different.
 */
export function permissionsIn(source: string, identity: IdentityName) {
	const found: Permissions = {};
	const purposes = source.matchAll(
		/identity: "(\w+)",[^{}]*permissions: \{([^{}]*)\}/g,
	);
	for (const [, name, list = ""] of purposes)
		if (name === identity)
			for (const [, permission = "", level] of list.matchAll(
				/(\w+): "(read|write)"/g,
			))
				if (found[permission] !== "write") found[permission] = level as Level;
	return found;
}

/** Which Apps of the project need more than GitHub lets them do so far. */
async function newPermissions(read: Read, { identities }: ProjectConfig) {
	const source = (await read(permissionsPath)) ?? "";
	return (["engineering", "review"] as const).flatMap((identity) => {
		const appId = identities[identity]?.appId;
		if (appId === undefined) return [];
		const permissions = missingPermissions(
			identity,
			permissionsIn(source, identity),
		);
		return Object.keys(permissions).length
			? [{ identity, appId, permissions }]
			: [];
	});
}

/** The switches that a version knows. The first ones had no such file. */
export const switchesIn = (source: string) =>
	switches.filter(({ name }) => source.includes(`"${name}"`));

/** What this version has or needs, and the installed one does not. */
export async function compareNeeds(read: Read, config: ProjectConfig) {
	const known = switchesIn((await read(switchesPath)) ?? "");
	return {
		settings: await newSettings(read),
		permissions: await newPermissions(read, config),
		switches: switches
			.filter((about) => !known.includes(about))
			.map(({ name, stops }) => ({ name, stops })),
		/** The switch that stops the installed version, if it has one. */
		masterSwitch: known.find(({ operation }) => !operation)?.name,
	};
}
export type Needs = Awaited<ReturnType<typeof compareNeeds>>;
