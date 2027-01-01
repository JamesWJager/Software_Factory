/** The repository variable that stops everything the factory does on GitHub. */
export const masterSwitch = "FACTORY_ENABLED";

/** Ends whatever asked, because a switch does not let it go on. */
export class HeldBack extends Error {
	constructor(
		message: string,
		/**
		 * `off` is what a person wanted. `unclear` is a value that means nothing,
		 * and `unreadable` says nothing about what anybody wanted.
		 */
		readonly reason: "off" | "unclear" | "unreadable",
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

export type SwitchValue = { value: string; changedAt: Date };

/** Says why a value holds the factory back, or nothing when it does not. */
function refusalFor(value: string) {
	if (value === "true") return undefined;
	if (value === "false")
		return new HeldBack(
			`The factory is turned off: ${masterSwitch} is "false" in the variables of this repository. It does nothing more until you set it to "true". Start this workflow by hand after that, and it catches up at once. Otherwise it does so at its next hourly start.`,
			"off",
		);
	const shown = JSON.stringify(
		value.length > 40 ? `${value.slice(0, 40)}...` : value,
	);
	return new HeldBack(
		`The factory holds its work: ${masterSwitch} is ${shown} in the variables of this repository, and only "true" lets it go on. Set it to "true" or "false".`,
		"unclear",
	);
}

/**
 * Asks for the current value every time, because a person can change it while a
 * job runs. After one refusal it refuses for the rest of the job, so that
 * nothing goes on from half of its work.
 */
export function switchKeeper(read: () => Promise<SwitchValue | undefined>) {
	let refusal: HeldBack | undefined;
	let next: ReturnType<MayWork> | undefined;

	async function ask() {
		// Others that waited with this one may have got a no meanwhile.
		if (refusal) throw refusal;
		const found = await read().catch((error) => {
			const reason = error instanceof Error ? error.message : String(error);
			refusal = new HeldBack(
				`The factory holds its work, because it cannot read the switch ${masterSwitch}. ${reason}`,
				"unreadable",
			);
		});
		// Projects from before the switches have none, and go on as they did.
		if (found) refusal ??= refusalFor(found.value);
		if (refusal) throw refusal;
		return found?.changedAt;
	}
	/** Whoever asks at the same moment shares a question, but never an old one. */
	const mayWork: MayWork = () => {
		next ??= Promise.resolve().then(() => {
			next = undefined;
			return ask();
		});
		return next;
	};
	return {
		mayWork,
		/** Why this job was held back, if it was. */
		get refusal() {
			return refusal;
		},
	};
}
