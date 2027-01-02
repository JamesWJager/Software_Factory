import type { PausableOperation } from "../../breakers/src/index.js";
import { mergingLevel } from "../../policy/src/index.js";

type Switch = {
	/** The repository variable. */
	name: string;
	/** The kind of work it stops. Without one, it stops everything. */
	operation?: PausableOperation;
	/** The same in words, for somebody who decides whether to use it. */
	stops: string;
	/** What people read first while it is off. */
	off: string;
	/** The same while nobody can tell what its value means. */
	held?: string;
	/** What happens to the work meanwhile, and afterwards. */
	meanwhile: string;
};

const goesOn =
	'Work then goes on at the next hourly start, unless a limit or a pause holds it too. To go on at once, open "Actions", choose "Software Factory" and press "Run workflow".';
/** Every switch there is. Whatever reads or lists them goes by this. */
export const switches: readonly [Switch, ...Switch[]] = [
	{
		name: "FACTORY_ENABLED",
		stops: "everything the factory does on GitHub",
		off: "The factory is turned off",
		held: "The factory holds its work",
		meanwhile: `It does nothing more until you set it to "true". ${goesOn}`,
	},
	{
		name: "IMPLEMENTATION_ENABLED",
		operation: "implementation",
		stops: "agents from writing code, corrections included",
		off: "No agent starts to write code",
		meanwhile: `That work waits until you set it to "true". ${goesOn}`,
	},
	{
		name: "REVIEW_ENABLED",
		operation: "review",
		stops: "agents from reviewing",
		off: "No agent starts a review",
		meanwhile: `Changes that need one wait until you set it to "true", and so do automatic merges. ${goesOn}`,
	},
	{
		name: "MERGE_ENABLED",
		operation: "merge",
		stops: `automatic merges, which need autonomy level ${mergingLevel} and pullRequests.mergeInto`,
		off: "The factory merges nothing by itself",
		meanwhile:
			"Whatever else allows a merge, it makes none while this is off. People can still merge, and the factory still checks the result.",
	},
	{
		name: "TICKET_CREATION_ENABLED",
		operation: "ticket-creation",
		stops: "the factory from opening tickets of its own",
		off: "The factory opens no tickets",
		meanwhile:
			'If a merge breaks a check, it only says so on the ticket of that merge. That stays so until you set it to "true".',
	},
];
/** The repository variable that stops everything the factory does on GitHub. */
export const masterSwitch = switches[0].name;

/** The switch that stops one kind of work. */
export function switchFor(operation: PausableOperation) {
	const found = switches.find((about) => about.operation === operation);
	if (!found) throw Error(`There is no switch for ${operation}`);
	return found;
}

export type SwitchValue = { value: string; changedAt: Date };

/** Ends whatever asked, because a switch does not let it go on. */
export class HeldBack extends Error {
	constructor(
		message: string,
		/**
		 * `off` is what a person wanted. `unclear` is a value that means nothing,
		 * and `unreadable` says nothing about what anybody wanted.
		 */
		readonly reason: "off" | "unclear" | "unreadable",
		/** What GitHub says about the switch, unless it could not be read. */
		readonly found?: SwitchValue & { name: string },
	) {
		super(message);
		this.name = "HeldBack";
	}
}
/**
 * For code that collects problems and goes on with the rest. Nothing goes on
 * after a refusal, so this throws it again.
 */
export function unlessHeldBack(error: unknown) {
	if (error instanceof HeldBack) throw error;
	return error;
}

/**
 * Fails with `HeldBack` unless the factory may go on at this moment. Answers
 * when somebody last changed the switch, if there is one.
 */
export type MayWork = () => Promise<Date | undefined>;

/**
 * Why one kind of work may not start at this moment, if so, and when somebody
 * last changed its switch. A no stops nothing else, so this does not fail.
 */
export type MayStart = (
	operation: PausableOperation,
) => Promise<{ refusal?: HeldBack; changedAt?: Date | undefined }>;

/** What a switch says, for people. Its value can be anything. */
export function factOf({ name, value }: NonNullable<HeldBack["found"]>) {
	const shown = JSON.stringify(
		value.length > 40 ? `${value.slice(0, 40)}...` : value,
	);
	return `${name} is ${shown} in the variables of this repository`;
}

/** Says why a value holds work back, or nothing when it does not. */
function refusalFor(
	{ name, off, held, meanwhile }: Switch,
	value: SwitchValue,
) {
	const found = { ...value, name };
	if (found.value === "true") return undefined;
	return found.value === "false"
		? new HeldBack(`${off}: ${factOf(found)}. ${meanwhile}`, "off", found)
		: new HeldBack(
				`${held ?? off}: ${factOf(found)}. That is neither "true" nor "false", so it counts as off. ${meanwhile} To keep it off, set it to "false".`,
				"unclear",
				found,
			);
}

type Read = (name: string) => Promise<SwitchValue | undefined>;

/**
 * Asks for the current value every time, because a person can change it while a
 * job runs. After one refusal it refuses for the rest of the job, so that
 * nothing goes on from half of its work.
 */
function keeperOf(about: Switch, read: Read) {
	let refusal: HeldBack | undefined;
	let next: ReturnType<MayWork> | undefined;

	async function ask() {
		// Others that waited with this one may have got a no meanwhile.
		if (refusal) throw refusal;
		const found = await read(about.name).catch((error) => {
			const reason = error instanceof Error ? error.message : String(error);
			refusal = new HeldBack(
				`${about.held ?? about.off}, because the factory cannot read the switch ${about.name}. ${reason}`,
				"unreadable",
			);
		});
		// Projects from before the switches have none, and go on as they did.
		if (found) refusal ??= refusalFor(about, found);
		if (refusal) throw refusal;
		return found?.changedAt;
	}
	/** Whoever asks at the same moment shares a question, but never an old one. */
	const mayGoOn: MayWork = () => {
		next ??= Promise.resolve().then(() => {
			next = undefined;
			return ask();
		});
		return next;
	};
	return { about, mayGoOn, refusal: () => refusal };
}

/** Keeps every switch of a project while one job runs. */
export function switchKeeper(read: Read) {
	const [master, ...parts] = switches;
	const all = keeperOf(master, read);
	const others = parts.map((about) => keeperOf(about, read));
	const mayStart: MayStart = async (operation) => {
		const keeper = others.find(({ about }) => about.operation === operation);
		if (!keeper) throw Error(`There is no switch for ${operation}`);
		try {
			return { changedAt: await keeper.mayGoOn() };
		} catch (error) {
			if (!(error instanceof HeldBack)) throw error;
			return { refusal: error, changedAt: error.found?.changedAt };
		}
	};
	return {
		mayWork: all.mayGoOn,
		mayStart,
		/** Why this job held something back, if it did. */
		refusals: () => [all, ...others].flatMap(({ refusal }) => refusal() ?? []),
	};
}
