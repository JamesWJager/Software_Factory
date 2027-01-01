/** Stops everything the factory does on GitHub. */
export const masterSwitch = "FACTORY_ENABLED";

/** Ends whatever asked, because a switch does not let it go on. */
export class HeldBack extends Error {
	constructor(
		message: string,
		/** Whether a person turned it off, so that nothing is wrong. */
		readonly isDeliberate: boolean,
	) {
		super(message);
		this.name = "HeldBack";
	}
}

/** Fails with `HeldBack` unless the factory may go on at this moment. */
export type MayWork = () => Promise<void>;

/** Says why a value holds the factory back, or nothing when it does not. */
function whyHeld(name: string, value: string | undefined) {
	// Projects from before the switches have none, and go on as they did.
	if (value === undefined || value === "true") return undefined;
	if (value === "false")
		return new HeldBack(
			`The factory is turned off: ${name} is "false" in the variables of this repository. It does nothing more until you set it to "true". Start this workflow by hand after that, and it catches up at once. Otherwise that can take up to two hours.`,
			true,
		);
	const shown = JSON.stringify(
		value.length > 40 ? `${value.slice(0, 40)}...` : value,
	);
	return new HeldBack(
		`The factory holds its work: ${name} is ${shown} in the variables of this repository, and only "true" lets it go on. Set it to "true" or "false".`,
		false,
	);
}

/**
 * Asks for the current value of a switch every time, because a person can change
 * it while a job runs. Once it held something back, the job does nothing more,
 * so that it never goes on from half of its work.
 */
export function switchKeeper(
	name: string,
	read: (name: string) => Promise<string | undefined>,
) {
	let refusal: HeldBack | undefined;
	let asking: Promise<void> | undefined;

	async function ask() {
		try {
			refusal = whyHeld(name, await read(name));
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			refusal = new HeldBack(
				`The factory holds its work, because it cannot read the switch ${name}. ${reason}`,
				false,
			);
		}
		if (refusal) throw refusal;
	}
	const mayWork: MayWork = async () => {
		if (refusal) throw refusal;
		// Writes that start together need only one answer.
		asking ??= ask().finally(() => {
			asking = undefined;
		});
		return asking;
	};
	return {
		mayWork,
		/** Why this job was held back, if it was. */
		get refusal() {
			return refusal;
		},
	};
}
